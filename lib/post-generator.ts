// Генератор постов через Claude (OpenRouter).
//
// Amy сама пишет драфты постов когда:
//   - очередь почти пустая (cron /api/cron/queue-refill)
//   - пользователь вызвал /generate в Telegram
//
// Каждый сгенерированный пост идёт в Telegram как pending_approval — публикация
// только после ручного ✅. До одобрения файл в queue/ НЕ создаётся (живёт в Redis).

import { listQueue, QueueItem } from './queue';
import {
  ContentGoal,
  GOAL_SPECS,
  pickNextGoal,
  rankGoals,
  DEFAULT_MIX,
} from './content-strategy';
import {
  buildCastdevContextFromTemplate,
  loadFindings,
  pickModuleForDiscovery,
} from './castdev';
import { getBrandVoicePrompt } from './brand';
import { listPendingDrafts } from './post-draft';

// Жёсткий лимит Threads на один пост.
const MAX_POST_CHARS = 500;
import { handleAt } from './brand-config';

// Тонкий wrapper над тем же OpenRouter что в lib/openrouter.ts, но без CommentContext.
async function chat(
  messages: Array<{ role: 'system' | 'user' | 'assistant'; content: string }>,
  maxTokens = 800
): Promise<string> {
  const key = process.env.OPENROUTER_API_KEY;
  if (!key) throw new Error('OPENROUTER_API_KEY не задан');
  const res = await fetch('https://openrouter.ai/api/v1/chat/completions', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${key}`,
      'Content-Type': 'application/json',
      'HTTP-Referer': 'https://your-app.vercel.app',
      'X-Title': 'Threads Bot - generator',
    },
    body: JSON.stringify({
      model: 'anthropic/claude-sonnet-4.6',
      messages,
      max_tokens: maxTokens,
      temperature: 0.85, // выше чем для ответов на комменты — нужно разнообразие
    }),
  });
  if (!res.ok) {
    const t = await res.text();
    throw new Error(`OpenRouter ${res.status}: ${t}`);
  }
  const data = (await res.json()) as { choices: Array<{ message: { content: string } }> };
  return data.choices[0]?.message?.content ?? '';
}

export interface GeneratedPost {
  goal: ContentGoal;
  castdev_module?: string; // только для discovery
  text_en: string; // готовый текст поста (на русском; имя поля оставлено для совместимости)
  suggested_filename: string; // например "2026-05-28-discovery-anxiety.md"
  rationale: string; // 1-2 строки на русском — почему такой пост
}

// Последние N постов из очереди (для понимания недавней ротации и анти-повторов)
async function recentPostedItems(n = 14): Promise<QueueItem[]> {
  const items = await listQueue();
  const posted = items.filter(
    (i) => String(i.frontmatter.status ?? '').toLowerCase() === 'posted'
  );
  posted.sort((a, b) => {
    const ta = String(a.frontmatter.published_at ?? a.path);
    const tb = String(b.frontmatter.published_at ?? b.path);
    return tb.localeCompare(ta);
  });
  return posted.slice(0, n);
}

function buildRecentContext(recent: QueueItem[]): string {
  if (recent.length === 0) return '(нет данных о последних постах)';
  return recent
    .map((it, i) => {
      const goal = it.frontmatter.goal ?? '(не указан)';
      const text = (it.posts[0] ?? '').slice(0, 200);
      return `${i + 1}. [goal: ${goal}] ${text}…`;
    })
    .join('\n\n');
}

// Узнаём какие цели были у последних N постов — для ротации
function extractRecentGoals(recent: QueueItem[]): ContentGoal[] {
  return recent
    .map((it) => String(it.frontmatter.goal ?? 'brand').toLowerCase() as ContentGoal)
    .filter((g): g is ContentGoal => g === 'subscribe' || g === 'discovery' || g === 'brand');
}

// Русские буквы → латиница, чтобы в имени файла было видно, о чём пост.
const TRANSLIT: Record<string, string> = {
  а: 'a', б: 'b', в: 'v', г: 'g', д: 'd', е: 'e', ё: 'e', ж: 'zh', з: 'z', и: 'i', й: 'y',
  к: 'k', л: 'l', м: 'm', н: 'n', о: 'o', п: 'p', р: 'r', с: 's', т: 't', у: 'u', ф: 'f',
  х: 'h', ц: 'c', ч: 'ch', ш: 'sh', щ: 'sch', ъ: '', ы: 'y', ь: '', э: 'e', ю: 'yu', я: 'ya',
};

function transliterate(text: string): string {
  return text
    .toLowerCase()
    .split('')
    .map((ch) => (ch in TRANSLIT ? TRANSLIT[ch] : ch))
    .join('');
}

// Посты, которые ещё НЕ опубликованы: одобренные в очереди (status: draft)
// и ждущие одобрения в Telegram. Учитываем их, чтобы новая пачка не
// повторяла их тип и тему (раньше приходили 3 почти одинаковых поста).
interface UpcomingPost {
  goal: ContentGoal;
  text: string;
}

async function upcomingPosts(): Promise<UpcomingPost[]> {
  const out: UpcomingPost[] = [];
  try {
    const items = await listQueue();
    for (const it of items) {
      const st = String(it.frontmatter.status ?? '').toLowerCase();
      if (st === '' || st === 'draft') {
        const g = String(it.frontmatter.goal ?? 'brand').toLowerCase() as ContentGoal;
        out.push({ goal: g, text: it.posts[0] ?? '' });
      }
    }
  } catch {
    // не критично — просто не учтём
  }
  try {
    const pending = await listPendingDrafts();
    for (const d of pending) out.push({ goal: d.goal, text: d.text_en });
  } catch {
    // не критично
  }
  return out.filter((p) => p.goal === 'subscribe' || p.goal === 'discovery' || p.goal === 'brand');
}

// =====================================================================
// Главная функция — сгенерить пост.
// Если goal=undefined — Amy сама выбирает по ротации.
// =====================================================================
// avoidGoals — типы, которые уже есть в текущей пачке (queue-refill): берём следующий по отставанию.
export async function generatePost(
  forceGoal?: ContentGoal,
  avoidGoals: ContentGoal[] = []
): Promise<GeneratedPost> {
  const recent = await recentPostedItems(14);
  const upcoming = await upcomingPosts();
  // Цели ещё не опубликованных постов тоже считаем, иначе в пачке будет один тип.
  const recentGoals = [...upcoming.map((u) => u.goal), ...extractRecentGoals(recent)];
  const ranked = rankGoals(recentGoals);
  const goal: ContentGoal =
    forceGoal ?? ranked.find((g) => !avoidGoals.includes(g)) ?? pickNextGoal(recentGoals);
  const spec = GOAL_SPECS[goal];

  // Для discovery — выбираем castdev-модуль и загружаем контекст из шаблона
  let castdevBlock = '';
  let castdevModuleId: string | undefined;
  if (goal === 'discovery') {
    const findings = await loadFindings();
    const castdevModule = pickModuleForDiscovery(findings);
    castdevModuleId = castdevModule.id;
    castdevBlock = `\n\n${await buildCastdevContextFromTemplate(findings)}`;
  }

  const recentBlock = buildRecentContext(recent);
  const upcomingBlock = upcoming.length
    ? upcoming.map((u, i) => `${i + 1}. [goal: ${u.goal}] ${u.text.slice(0, 200)}…`).join('\n\n')
    : '(нет)';

  const userPrompt = `
Сгенери ОДИН пост для Threads-аккаунта ${handleAt()}.
Пиши ТОЛЬКО на русском языке, обращение к читателю на «вы».

# Тип поста: ${goal}
${spec.description}

## Структура
${spec.structure}

## Оптимизируем под
${spec.optimize_for}

## Чего НЕ делать
${spec.avoid.map((a) => `- ${a}`).join('\n')}

## Целевая длина первого поста
${spec.target_length_chars[0]}–${spec.target_length_chars[1]} символов. ЖЁСТКИЙ ЛИМИТ THREADS — ${MAX_POST_CHARS} символов вместе с пробелами и переносами строк, превышать нельзя.${castdevBlock}

## Последние ${recent.length} постов аккаунта (чтобы не повторяться по теме/хуку/деталям)
${recentBlock}

## Уже написаны и ждут публикации или одобрения (НЕ повторяй их тему, хук и формулировки)
${upcomingBlock}

## Формат ответа — СТРОГО JSON
{
  "text_en": "готовый текст поста НА РУССКОМ ЯЗЫКЕ, без кавычек",
  "rationale": "1-2 предложения на русском — почему такой пост, что именно ловим"
}

Никаких пояснений вне JSON.
`.trim();

  const raw = await chat(
    [
      { role: 'system', content: await getBrandVoicePrompt() },
      { role: 'user', content: userPrompt },
    ],
    900
  );

  // Парсим JSON (модель иногда оборачивает в ```json)
  let cleaned = raw.trim();
  const fenced = cleaned.match(/```(?:json)?\s*([\s\S]*?)\s*```/);
  if (fenced) cleaned = fenced[1];
  let parsed: { text_en: string; rationale: string };
  try {
    parsed = JSON.parse(cleaned);
  } catch (e) {
    throw new Error(`LLM вернул не-JSON: ${raw.slice(0, 300)}`);
  }

  const text = (parsed.text_en ?? '').trim().replace(/^["«'"]|["»'"]$/g, '');
  if (!text) throw new Error(`LLM вернул пустой text_en: ${raw.slice(0, 300)}`);

  // Лимит Threads: если пост длиннее 500 символов, просим модель сократить.
  let finalText = text;
  for (let attempt = 0; attempt < 2 && finalText.length > MAX_POST_CHARS; attempt++) {
    const shorter = await chat(
      [
        { role: 'system', content: await getBrandVoicePrompt() },
        {
          role: 'user',
          content:
            `Сократи этот пост до ${MAX_POST_CHARS - 60} символов максимум (сейчас ${finalText.length}). ` +
            `Сохрани смысл, голос, обращение на «вы» и финальную фразу. Верни ТОЛЬКО текст поста, без кавычек и пояснений.\n\n"""\n${finalText}\n"""`,
        },
      ],
      700
    );
    const cut = shorter.trim().replace(/^["«'"]|["»'"]$/g, '');
    if (cut) finalText = cut;
  }
  if (finalText.length > MAX_POST_CHARS) {
    throw new Error(`Пост длиннее ${MAX_POST_CHARS} символов (${finalText.length}) даже после сокращения`);
  }

  // Имя файла: дата + цель + slug из первых слов
  const today = new Date().toISOString().slice(0, 10);
  const slug = transliterate(finalText)
    .toLowerCase()
    .replace(/[^a-z0-9\s-]/g, '')
    .split(/\s+/)
    .slice(0, 5)
    .join('-')
    .slice(0, 50)
    || 'untitled';
  const filename = `${today}-amy-${goal}-${slug}.md`;

  return {
    goal,
    castdev_module: castdevModuleId,
    text_en: finalText,
    suggested_filename: filename,
    rationale: parsed.rationale ?? '',
  };
}
