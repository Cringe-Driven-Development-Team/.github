import { escapeHtml, fitHtml, link, mention, truncate } from './format';
import { SERVICES, SERVICE_NAMES, sameVersion, servicePassed, type ServiceVersion } from './backend-release-evidence';
import type { ReleaseApi, VerifiedJob, VerifiedOperation, VerifiedRun } from './release-api';
import type { OutgoingMessage } from './store';

export const BACKEND_REPO = 'Cringe-Driven-Development-Team/backend';
const root = `https://github.com/${BACKEND_REPO}`;
interface Config { topic: number; siteUrl: string; userMap?: Record<string, string | number> }
export function backendResultKey(kind: 'deploy' | 'rollback', run: VerifiedRun): string {
  return `result:${BACKEND_REPO}:${kind}:${run.id}:${run.attempt}`;
}
function evidence(run: VerifiedRun, successful: boolean) {
  const health = run.steps?.find(s => s.name === 'Health check')?.outcome;
  const switched = run.steps?.find(s => s.name === 'Switch backend')?.outcome;
  return {
    switched: switched === 'success',
    checked: successful || health === 'success',
    health: successful || health === 'success' ? '✅' : health === 'failure' ? '❌' : '⚪',
    state: successful || health === 'success' ? 'Выбранная версия подтверждена обязательными проверками.'
      : switched === 'success' ? 'Новая версия запущена на этапе переключения; итоговое состояние после проверки не подтверждено.'
      : switched === 'skipped' ? 'Переключение не выполнялось. Состояние прода: неизвестно.' : 'Состояние прода: неизвестно.',
    failed: run.steps?.find(s => s.outcome === 'failure' || s.outcome === 'cancelled')?.name,
  };
}
function buttons(run: VerifiedRun, config: Config, report: string, rollback: boolean,
  prRows: { text: string; url: string }[][] = [], compareUrl?: string) {
  return [
    [{ text: '🌐 Открыть прод', url: config.siteUrl }, { text: '↩️ Откатить', url: `${root}/actions/workflows/rollback.yml` }],
    ...prRows,
    [{ text: 'Полный отчёт', url: report }, ...(compareUrl ? [{ text: 'Изменения', url: compareUrl }] : [])],
    [{ text: rollback ? 'Логи отката' : 'Логи выкатки', url: `${run.url}/attempts/${run.attempt}` }],
  ];
}
function versionLink(version: ServiceVersion | undefined): string {
  if (!version) return 'не подтверждена';
  const shortDigest = version.image_ref.split('@sha256:')[1]!.slice(0, 8);
  return `${link(version.source_sha.slice(0, 7), `${root}/commit/${version.source_sha}`)} · <code>${shortDigest}</code>`;
}

function backendPublicationMessage(op: VerifiedOperation, config: Config): OutgoingMessage {
  const target = op.release!;
  const lines = [
    '<b>📦 Релиз бэка подготовлен</b>',
    link(op.sha.slice(0, 7), target.url),
    '',
    ...SERVICES.map(service => `${SERVICE_NAMES[service]}: ${versionLink(op.backendPublication?.[service])}`),
    '',
    'Комплект образов готов к выкладке.',
    '',
    'Тег для CD (поле release_tag):',
    `<code>${escapeHtml(target.tag)}</code>`,
  ];
  return {
    topic: config.topic, html: fitHtml(lines.join('\n')),
    keyboard: [
      [{ text: 'GitHub Release', url: target.url }, { text: 'CI', url: op.run.url }],
      [{ text: 'Выкатить', url: `${root}/actions/workflows/cd.yml` }],
    ],
    release: {
      repository: BACKEND_REPO, kind: 'ready', sha: op.sha, releaseId: target.id,
      key: `ready:${BACKEND_REPO}:${op.sha}`, operationKey: `publication:${BACKEND_REPO}:${op.sha}`,
    },
  };
}

async function backendMicroservicesMessage(op: VerifiedOperation, api: ReleaseApi, config: Config): Promise<OutgoingMessage> {
  const deployment = op.backendDeployment!, result = deployment.result;
  const rollback = op.kind === 'rollback', start = op.state === 'in_progress';
  const action = rollback ? 'rollback' : 'deploy', title = rollback ? 'Откат бэка' : 'Выкатка бэка';
  const reportUrl = op.notification.report_url ?? `${op.run.url}#summary`;
  const successful = op.state === 'success' && !!result && deployment.selected.every(service =>
    servicePassed(result.checks[service]) && sameVersion(result.observed[service], deployment.desired[service]));
  const partial = !start && !successful && !!result && deployment.selected.some(service => {
    const observed = result.observed[service];
    return observed && !sameVersion(observed, deployment.before[service]);
  });
  const resultText = start ? (rollback ? 'начался' : 'началась') : successful ? 'успешно' : partial ? 'частично' : 'ошибка';
  const lines = [
    `<b>${start ? '⏳' : successful ? '✅' : partial ? '⚠️' : '❌'} ${title}: ${resultText}</b>`,
    `${escapeHtml(config.siteUrl)} · production`, '',
  ];
  const comparisons: { text: string; url: string }[][] = [];
  const detailLines: number[] = [];
  const changes = new Map<string, ReturnType<ReleaseApi['changes']>>();
  for (const service of deployment.selected) {
    const before = deployment.before[service], target = deployment.desired[service], observed = result?.observed[service];
    const after = start ? target : observed, name = SERVICE_NAMES[service];
    const checks = result?.checks[service];
    const state = start ? 'запрошен' : servicePassed(checks) ? '✅ подтверждён'
      : Object.values(checks ?? {}).includes('failed') ? '❌ ошибка проверки' : '⚪ проверки не подтверждены';
    lines.push(`<b>${name}</b> · ${state}`, `${versionLink(before)} → ${versionLink(after)}`);
    if (!start && !sameVersion(target, observed)) lines.push(`Цель: ${versionLink(target)}`);
    if (before && after && before.source_sha !== after.source_sha) {
      const base = rollback ? after.source_sha : before.source_sha;
      const head = rollback ? before.source_sha : after.source_sha;
      const compare = `${root}/compare/${base}...${head}`;
      const comparison: { text: string; url: string }[] = [{ text: `Изменения ${name}`, url: compare }];
      const detailIndex = lines.length;
      try {
        const key = `${base}...${head}`;
        if (!changes.has(key)) changes.set(key, api.changes(base, head));
        const change = await changes.get(key)!;
        const issue = change.issues[0], pr = change.prs[0];
        const item = issue ? { title: issue.title, url: `https://github.com/${issue.repo}/issues/${issue.number}` } : pr;
        if (change.complete && item) lines.push(`• ${link(escapeHtml(truncate(item.title.replace(/\s+/g, ' '), 115)), item.url)}`);
        else if (!change.complete) lines.push('Список изменений неполный.');
        if (change.complete && pr) comparison.push({ text: `PR #${pr.number}`, url: pr.url });
      } catch {
        lines.push('Список изменений недоступен.');
      }
      if (lines.length > detailIndex) detailLines.push(detailIndex);
      comparisons.push(comparison);
    }
    lines.push('');
  }
  const failed = op.run.steps?.find(s => s.outcome === 'failure' || s.outcome === 'cancelled');
  if (!start && failed) lines.push(`Этап сбоя: ${escapeHtml(truncate(failed.name, 100))}`);
  lines.push(`Запустил: ${mention(op.run.actor, config.userMap)}`);
  let html = lines.join('\n');
  // Сначала убираем необязательные детали, сохраняя версии всех сервисов и итоговые строки.
  while (html !== fitHtml(html) && detailLines.length) {
    lines.splice(detailLines.pop()!, 1);
    html = lines.join('\n');
  }
  return {
    topic: config.topic, html: fitHtml(html),
    keyboard: buttons(op.run, config, reportUrl, rollback, comparisons),
    release: { repository: BACKEND_REPO, action, attempt: op.run.attempt, kind: start ? 'start' : 'result',
      key: start ? `start:${BACKEND_REPO}:${op.id}` : backendResultKey(action, op.run), deploymentId: op.id, runId: op.run.id },
  };
}

export async function backendOperationMessage(op: VerifiedOperation, api: ReleaseApi, config: Config): Promise<OutgoingMessage> {
  if (op.kind === 'publish') return backendPublicationMessage(op, config);
  if (op.backendDeployment) return backendMicroservicesMessage(op, api, config);
  const rollback = op.kind === 'rollback', start = op.state === 'in_progress';
  const reportUrl = op.notification.report_url ?? `${op.run.url}#summary`;
  const fact = evidence(op.run, op.state === 'success');
  const lines = [
    `<b>${start ? '⏳' : fact.checked ? '✅' : '❌'} ${rollback ? 'Откат' : 'Выкатка'} бэка: ${start ? (rollback ? 'начался' : 'началась') : fact.checked ? 'успешно' : 'ошибка'}</b>`,
    `${escapeHtml(config.siteUrl)} · production`,
    ...(start ? [] : ['', `<b>Версия:</b> ${op.notification.base_sha ? link(op.notification.base_sha.slice(0,7), `${root}/commit/${op.notification.base_sha}`) : 'неизвестна'} → ${fact.checked || fact.switched ? link(op.sha.slice(0,7), `${root}/commit/${op.sha}`) : 'неизвестна'}`]),
    '',
  ];
  const taskLines = [`<b>${rollback ? 'Отменённые задачи' : 'Задачи'}</b>`];
  let prRows: { text: string; url: string }[][] = [];
  try {
    const changes = await api.changes(rollback ? op.sha : op.notification.base_sha, rollback ? (op.notification.base_sha ?? op.sha) : op.sha);
    if (!changes.complete || (rollback && op.notification.base_sha === null)) taskLines.push('Данные об изменениях неполные — см. полный отчёт.');
    else {
      const entries = [
        ...changes.issues.map(i => ({title:i.title,url:`https://github.com/${i.repo}/issues/${i.number}`})),
        ...changes.prs.filter(pr=>!changes.issues.some(i=>i.prNumbers.includes(pr.number))).map(pr=>({title:pr.title,url:pr.url})),
      ];
      if (entries.length===1) taskLines[0]=`<b>${rollback ? 'Отменённая задача' : 'Задача'}</b>`;
      taskLines.push(...entries.slice(0,3).map(i=>`• ${link(escapeHtml(truncate(i.title.replace(/\s+/g,' '),140)),i.url)}`));
      if (!entries.length) taskLines.push('Связанных изменений нет.');
      if (entries.length>3) taskLines.push(link('Остальные изменения в полном отчёте',reportUrl));
      const prs=changes.prs.slice(0,3).map(pr=>({text:changes.prs.length===1?'PR':`PR #${pr.number}`,url:pr.url}));
      for(let i=0;i<prs.length;i+=2) prRows.push(prs.slice(i,i+2));
    }
  } catch { taskLines.push('Данные об изменениях неполные — см. полный отчёт.'); }
  lines.push(...taskLines);
  if (!start) {
    lines.push('',`Health Check ${fact.health}`);
    if (!fact.checked) lines.push(fact.state);
    if (fact.failed) lines.push(`Этап сбоя: ${escapeHtml(fact.failed)}`);
    if (fact.checked && op.state !== 'success') lines.push('Проверки прошли; подробности последующей ошибки — в полном отчёте.');
  }
  lines.push('',`Запустил: ${mention(op.run.actor, config.userMap)}`);
  const compareUrl=op.notification.base_sha ? `${root}/compare/${rollback?op.sha:op.notification.base_sha}...${rollback?op.notification.base_sha:op.sha}` : undefined;
  const keyboard=buttons(op.run, config, reportUrl, rollback, prRows, compareUrl);
  return { topic:config.topic, html:fitHtml(lines.join('\n')), keyboard,
    release: {repository:BACKEND_REPO,action:op.kind,attempt:op.run.attempt,
      kind:start?'start':'result',key:start?`start:${BACKEND_REPO}:${op.id}`:backendResultKey(op.kind,op.run),deploymentId:op.id,runId:op.run.id} };
}
export function backendJobMessage(job: VerifiedJob, config: Config): OutgoingMessage {
  const rollback=job.run.workflow==='Rollback', kind=rollback?'rollback':'deploy';
  const versioned = job.operation?.backendDeployment || job.run.steps?.some(step => step.name === 'Upload deployment evidence');
  const fact = evidence(versioned ? { ...job.run, steps: null } : job.run, false);
  const lines=[`<b>${fact.checked?'✅':job.conclusion==='cancelled'?'⚪':'❌'} ${rollback?'Откат':'Выкатка'} бэка: ${fact.checked?'успешно':job.conclusion==='cancelled'?'отменено':'ошибка'}</b>`,
    `${escapeHtml(config.siteUrl)} · production`, '', `Health Check ${fact.health==='❌'?'⚪':fact.health}`,
    fact.checked ? 'Проверки прошли; поздняя ошибка не меняет результат выкатки. Подробности — в полном отчёте.' : 'Состояние прода: неизвестно. Подробности — в полном отчёте.',
    `Этап сбоя: ${escapeHtml(job.failedStep??fact.failed??'см. логи')}`,'',`Запустил: ${mention(job.run.actor,config.userMap)}`];
  return {topic:config.topic,html:fitHtml(lines.join('\n')),keyboard:buttons(job.run,config,`${job.run.url}#summary`,rollback),
    release:{repository:BACKEND_REPO,action:kind,kind:'job-error',key:backendResultKey(kind,job.run),runId:job.run.id,attempt:job.run.attempt,jobId:job.id}};
}
