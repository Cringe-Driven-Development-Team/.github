/** Безопасное имя операции и известный идентификатор объекта. */
export interface GitHubOperation {
  operation: string;
  kind: 'read' | 'write';
  pr?: number;
  issue?: number;
  issueId?: string;
  sha?: string;
}

/** Часы для расчёта сроков GitHub и общего бюджета пауз. */
export interface RetryClock {
  now(): number;
  sleep(ms: number): Promise<void>;
}

type Stage = 'request' | 'response' | 'body';
type Category = 'timeout' | 'network' | 'http' | 'rate-limit' | 'invalid-json' | 'graphql' | 'invalid-response';
const graphCodes = ['RATE_LIMITED', 'FORBIDDEN', 'UNAUTHORIZED', 'NOT_FOUND', 'INSUFFICIENT_SCOPES', 'BAD_USER_INPUT', 'GRAPHQL_VALIDATION_FAILED'] as const;
type GraphCode = typeof graphCodes[number];

interface Failure {
  stage: Stage;
  category: Category;
  status?: number;
  requestId?: string;
  code?: GraphCode;
  retryAfterMs?: number;
  retryAt?: number;
}

class GitHubFailure extends Error {
  constructor(readonly details: Failure) {
    super(details.category);
  }
}

/** Сообщение об окончательном отказе, собранное из проверенных полей запроса. */
export class GitHubRequestError extends Error {}

const defaultClock: RetryClock = { now: () => Date.now(), sleep: ms => Bun.sleep(ms) };
const maxDate = 8.64e15;

function safeNumber(value?: number) {
  return value !== undefined && Number.isSafeInteger(value) && value > 0;
}

/** Проверяет формат современных и устаревших GitHub node ID для issue. */
export function safeIssueId(value: unknown): value is string {
  return typeof value === 'string' && /^(?:I_[A-Za-z0-9_-]{1,120}|MDU6SXNzdWU[A-Za-z0-9+/]{1,108}={0,2})$/.test(value);
}

function operationFields({ operation, pr, issue, issueId, sha }: GitHubOperation) {
  return [
    'operation=' + (/^(?:[A-Za-z_][A-Za-z0-9_]{0,79}|GET (?:compare|deployments|deployment statuses))$/.test(operation) ? operation : 'GitHub'),
    safeNumber(pr) ? 'pr=' + pr : '',
    safeNumber(issue) ? 'issue=' + issue : safeIssueId(issueId) ? 'issueId=' + issueId : '',
    sha && /^[a-f0-9]{40}$/.test(sha) ? 'sha=' + sha : '',
  ].filter(Boolean).join(' ');
}

function failureFields({ stage, category, status, code, requestId }: Failure) {
  return [
    'stage=' + stage,
    'category=' + category,
    status ? 'status=' + status : '',
    code ? 'code=' + code : '',
    requestId ? 'requestId=' + requestId : '',
  ].filter(Boolean).join(' ');
}

function retryDelay(details: Failure, now: number, attempt: number, fallbackDelay: number) {
  if (details.category === 'rate-limit') {
    const { retryAfterMs, retryAt } = details;
    if (retryAfterMs === undefined && retryAt === undefined) return fallbackDelay;
    return Math.max(0, retryAfterMs ?? 0, (retryAt ?? now) - now);
  }
  if (details.category === 'timeout' || details.category === 'network'
    || (details.category === 'http' && [500, 502, 503, 504].includes(details.status ?? 0))) {
    return attempt === 1 ? 1000 : 2000;
  }
}

/** Ограничивает число отправок чтения, общий бюджет пауз и длительность каждой попытки. */
export async function runGitHubRequest<T>(
  context: GitHubOperation,
  send: (signal: AbortSignal) => Promise<T>,
  clock: RetryClock = defaultClock,
): Promise<T> {
  const operation = operationFields(context);
  let budget = 90_000;
  let fallbackDelay = 60_000;
  for (let attempt = 1; ; attempt++) {
    try {
      const result = await send(AbortSignal.timeout(20_000));
      if (attempt > 1) console.warn(`GitHub ${operation} attempt=${attempt} decision=recovered`);
      return result;
    } catch (error) {
      const details: Failure = error instanceof GitHubFailure
        ? error.details
        : { stage: 'request', category: 'invalid-response' };
      const now = clock.now();
      const delay = retryDelay(details, now, attempt, fallbackDelay);
      const retry = context.kind === 'read' && attempt < 3 && delay !== undefined && delay <= budget;
      const timing = delay !== undefined && (retry || details.category === 'rate-limit')
        ? ` delayMs=${delay} retryAt=${new Date(Math.min(maxDate, now + delay)).toISOString()}`
        : '';
      const message = `GitHub ${operation} ${failureFields(details)} attempt=${attempt} decision=${retry ? 'retry' : 'stop'}${timing}`;
      console.warn(message);
      if (!retry) throw new GitHubRequestError(message);
      if (details.category === 'rate-limit' && details.retryAfterMs === undefined && details.retryAt === undefined) fallbackDelay = 120_000;
      budget -= delay;
      await clock.sleep(delay);
    }
  }
}

function httpDetails(response: Response) {
  const requestId = response.headers.get('x-github-request-id');
  return {
    status: response.status,
    requestId: requestId && requestId.length <= 80 && /^[a-f0-9]+(?::[a-f0-9]+){1,5}$/i.test(requestId) ? requestId : undefined,
  };
}

function limitTiming(response: Response) {
  const retryAfter = response.headers.get('retry-after') ?? '';
  const retryAfterMs = /^\d+$/.test(retryAfter) ? Math.min(maxDate, Number(retryAfter) * 1000) : undefined;
  const retryDate = /^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun), \d{2} [A-Z][a-z]{2} \d{4} \d{2}:\d{2}:\d{2} GMT$/.test(retryAfter)
    ? Date.parse(retryAfter) : NaN;
  const exhausted = response.headers.get('x-ratelimit-remaining') === '0';
  const reset = response.headers.get('x-ratelimit-reset') ?? '';
  const resetAt = exhausted && /^\d+$/.test(reset) ? Math.min(maxDate, Number(reset) * 1000) : -Infinity;
  const retryAt = Math.max(resetAt, Number.isFinite(retryDate) ? retryDate : -Infinity);
  return { exhausted, retryAfterMs, retryAt: Number.isFinite(retryAt) ? retryAt : undefined };
}

function rateLimit(response: Response, stage: 'response' | 'body', code?: GraphCode) {
  return new GitHubFailure({ ...httpDetails(response), ...limitTiming(response), stage, category: 'rate-limit', code });
}

function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

async function transfer<T>(send: () => Promise<T>, signal: AbortSignal, response?: Response): Promise<T> {
  try {
    return await send();
  } catch (error) {
    throw new GitHubFailure({
      ...(response && httpDetails(response)),
      stage: response ? 'body' : 'request',
      category: signal.aborted || (error instanceof Error && error.name === 'TimeoutError') ? 'timeout' : 'network',
    });
  }
}

/** Отправляет запрос и читает JSON с одним таймаутом на сеть и тело. */
export async function requestGitHubJson(url: string, init: RequestInit, signal: AbortSignal) {
  const response = await transfer(() => fetch(url, { ...init, redirect: 'manual', signal }), signal);
  if (!response.ok) {
    if (response.status === 429) throw rateLimit(response, 'response');
    if (response.status === 403) {
      const { exhausted, retryAfterMs, retryAt } = limitTiming(response);
      if (exhausted || retryAfterMs !== undefined || retryAt !== undefined) throw rateLimit(response, 'response');
      const text = await transfer(() => response.text(), signal, response);
      let body: unknown;
      try { body = JSON.parse(text); } catch { /* A non-JSON body does not confirm a rate limit. */ }
      if (object(body) && typeof body.message === 'string' && /^You have exceeded a secondary rate limit\b/i.test(body.message)) {
        throw rateLimit(response, 'response');
      }
    }
    throw new GitHubFailure({ ...httpDetails(response), stage: 'response', category: 'http' });
  }

  const text = await transfer(() => response.text(), signal, response);
  try {
    const body: unknown = JSON.parse(text);
    return { response, body };
  } catch {
    throw new GitHubFailure({ ...httpDetails(response), stage: 'body', category: 'invalid-json' });
  }
}

function graphErrorCodes(error: unknown) {
  if (!object(error)) return [];
  const { type, extensions } = error;
  const code = object(extensions) ? extensions.code : undefined;
  return [type, code].filter(value => value !== undefined);
}

/** Проверяет оболочку GraphQL и, для записи, идентификатор обновлённой карточки. */
export function graphData(body: unknown, response: Response, expectedItem?: string) {
  if (object(body)) {
    if (Array.isArray(body.errors) && body.errors.length) {
      const codes = body.errors.map(graphErrorCodes);
      if (response.status === 200 && codes.every(values => values.length && values.every(value => value === 'RATE_LIMITED'))) {
        throw rateLimit(response, 'body', 'RATE_LIMITED');
      }
      const known = codes.flat();
      const code = graphCodes.find(value => value !== 'RATE_LIMITED' && known.includes(value))
        ?? (known.includes('RATE_LIMITED') ? 'RATE_LIMITED' : undefined);
      throw new GitHubFailure({ ...httpDetails(response), stage: 'body', category: 'graphql', code });
    }

    if ((!Object.hasOwn(body, 'errors') || Array.isArray(body.errors)) && object(body.data)) {
      if (expectedItem === undefined) return body.data;
      const update = body.data.updateProjectV2ItemFieldValue;
      if (object(update) && object(update.projectV2Item) && update.projectV2Item.id === expectedItem) return body.data;
    }
  }
  throw new GitHubFailure({
    ...httpDetails(response), stage: 'body', category: expectedItem === undefined ? 'graphql' : 'invalid-response',
  });
}
