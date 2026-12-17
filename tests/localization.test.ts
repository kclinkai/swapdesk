import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, writeFileSync, fsyncSync } from 'node:fs';
import { join } from 'node:path';
import ts from 'typescript';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { translate, localizeMessage } from '../shared/localization';
import { localizeMessageWithCatalog, registerLocaleCatalog } from '../shared/localization-runtime';
import { messages } from '../shared/messages';
import { enMessages } from '../shared/messages-en';
import { zhMessages } from '../shared/messages-zh';
import { removalIssues, removalNotice } from '../shared/account-removal';
import { localeSchema } from '../shared/locale';
import { formatStatusline } from '../electron/cli-presentation';
import { stripVTControlCharacters } from 'node:util';
import { Store } from '../electron/store';
import { Controller, commandSchema } from '../electron/controller';
import type { StateFileOperations } from '../electron/state-file';
import { readStoredState, temporary } from './helpers';
import { helpActionLabels, helpEntries, helpTopics } from '../src/help-content';
import { searchHelp } from '../src/help-search';
import {
  I18nProvider,
  cachedCollator,
  cachedDateFormat,
  ensureLocaleLoaded,
  formatChartDate,
  formatCompactResetTime,
  formatFullDateTime,
  formatPlural,
  formatShortDateTime,
  isLocaleLoaded,
  setLocale,
  t as rendererT,
  useI18n,
} from '../src/i18n';

test('fresh installations default to English while legacy Korean state retains its language', t => {
  const root = temporary(t), store = new Store(root);
  assert.equal(store.state.settings.language, 'en');
  const legacy = JSON.parse(readFileSync(store.file, 'utf8')); delete legacy.settings.language;
  writeFileSync(store.file, JSON.stringify(legacy));
  const migrated = new Store(root); assert.equal(migrated.state.settings.language, 'ko');
  migrated.commit({settings:{...migrated.state.settings,language:'zh-CN'}});
  assert.equal(readStoredState(root).settings.language, 'zh-CN');
  assert.equal(localeSchema.safeParse('zh-TW').success, false);
});

test('language settings persist through typed commands, reject conflicts, and preserve saved language on save failure', async t => {
  let c: Controller;
  const root = temporary(t, () => c?.shutdown());
  c = new Controller(root,join(root,'.swapdesk'),{openFolder:async()=>{},pickDirectory:async()=>null,setLaunchAtLogin:()=>{},copyText:async()=>{},readText:async()=>''},()=>{});
  await c.invoke({type:'settings.update',settings:{language:'zh-CN'},expected:{language:'en'}});
  assert.equal(c.snapshot().settings.language,'zh-CN');
  assert.equal(readStoredState(c.store.directory).settings.language,'zh-CN');
  await assert.rejects(c.invoke({type:'settings.update',settings:{language:'ko'},expected:{language:'en'}}), /설정이.*변경/);
  assert.equal(commandSchema.safeParse({type:'settings.update',settings:{language:'invalid'}}).success,false);
  const io=(c.store as unknown as {writer:{io:StateFileOperations}}).writer.io;
  let fail=true;io.fsyncSync=fd=>{if(fail){fail=false;throw Error('Controlled locale save failure');}fsyncSync(fd);};
  await assert.rejects(c.invoke({type:'settings.update',settings:{language:'ko'},expected:{language:'zh-CN'}}), /Controlled locale save failure/);
  assert.equal(c.snapshot().settings.language,'zh-CN');
  assert.equal(readStoredState(c.store.directory).settings.language,'zh-CN');
});

test('catalog covers renderer message keys and preserves interpolation arguments in both languages', () => {
  const slots=(value:string)=>[...new Set(value.match(/\{\d+\}/g)||[])].sort();
  for(const [source,values] of Object.entries(messages)) for(const value of values){assert.ok(value.trim(),source);assert.deepEqual(slots(value),slots(source),source);}
  for(const path of [...readdirSync('src').filter(name=>/\.tsx?$/.test(name)).map(name=>join('src',name)), 'electron/application.ts']) {
    const file=ts.createSourceFile(path,readFileSync(path,'utf8'),ts.ScriptTarget.Latest,true,path.endsWith('tsx')?ts.ScriptKind.TSX:ts.ScriptKind.TS);
    const visit=(node:ts.Node)=>{if(ts.isCallExpression(node)&&ts.isIdentifier(node.expression)&&node.expression.text==='t'&&node.arguments[0]&&ts.isStringLiteral(node.arguments[0]))assert.ok(Object.hasOwn(messages,node.arguments[0].text),`${path}: ${node.arguments[0].text}`);ts.forEachChild(node,visit);};visit(file);
  }
  assert.equal(translate('{0} 리셋권을', 'en', ['Weekly']), 'the “Weekly” reset credit');
  assert.equal(translate('{0} 리셋권을', 'zh-CN', ['Weekly']), '“Weekly”重置券');
  assert.equal(translate('{0} Codex 리셋권', 'zh-CN', ['Personal']), 'Personal Codex 重置券');
  assert.equal(translate('기본 ~/.{0} 설정 가져오기', 'en', ['claude']), 'Import settings from default ~/.claude');
  assert.equal(translate('{0} 설정 가져오기', 'zh-CN', ['Personal']), '从 Personal 导入设置');
  const source='{0} 실행 파일 선택', name='내 프로젝트 / My account';
  assert.ok(translate(source,'en',[name]).includes(name));assert.ok(translate(source,'zh-CN',[name]).includes(name));
  const generated=translate('{0}의 유효기간이 하루 이내로 남았습니다.','en',[name]);
  assert.equal(localizeMessage(generated,'zh-CN'),translate('{0}의 유효기간이 하루 이내로 남았습니다.','zh-CN',[name]));
  assert.equal(localizeMessage(generated,'ko'),translate('{0}의 유효기간이 하루 이내로 남았습니다.','ko',[name]));
  assert.equal(localizeMessage('External provider: 프로젝트 이름','en'),'External provider: 프로젝트 이름');
});

test('language changes preserve multiline values in messages anchored at either end', () => {
  const languages = ['ko', 'en', 'zh-CN'] as const;
  const values = ['Example (A)\n東京', '7'];
  for (const key of ['{0} 설정 위치로 이동', '{0}의 유효기간이 하루 이내로 남았습니다.', '서버 리셋권 {0}개 · 수동 {1}개']) {
    for (const from of languages) for (const to of languages) {
      assert.equal(localizeMessage(translate(key, from, values), to), translate(key, to, values));
    }
  }
  assert.equal(localizeMessage('기타분', 'en'), '기타분');
});

test('account removal notices translate known steps while keeping provider output and filenames verbatim', () => {
  const action = '등록한 폴더를 확인할 수 없어 스킬 연결을 보존했습니다.';
  for (const detail of ['설정', '/fixture/설정', 'External: 프로젝트 이름', removalIssues.skills]) {
    const notice = [removalNotice, removalIssues.cli, detail, removalIssues.skills, action].join('\n');
    const english = localizeMessage(notice, 'en');
    assert.equal(english, [translate(removalNotice, 'en'), translate(removalIssues.cli, 'en'), detail,
      translate(removalIssues.skills, 'en'), translate(action, 'en')].join('\n'));
    assert.equal(localizeMessage(localizeMessage(english, 'zh-CN'), 'ko'), notice);
  }
  for (const parts of [
    [removalNotice, '설정', '파일'], [removalNotice, removalIssues.cli],
    [removalNotice, removalIssues.cli, 'file', removalIssues.confirmed, 'file'],
    ['External provider', removalIssues.cli, '설정'],
  ]) assert.equal(localizeMessage(parts.join('\n'), 'en'), parts.join('\n'));
});

test('offline help supports each page, global multilingual search, term scopes, aliases and empty results', () => {
  assert.equal(new Set(helpTopics.map(topic=>topic.page)).size,8);
  assert.equal(new Set(helpEntries.map(entry=>entry.id)).size,helpEntries.length);
  for(const topic of helpTopics){const page=searchHelp(helpEntries,'','page',topic.page);assert.equal(page[0].id,topic.id);}
  for(const entry of helpEntries) for(const language of ['en','zh-CN','ko'] as const){assert.ok(entry.title[language]);assert.ok(entry.summary[language]);}
  for(const query of ['cache','캐시','缓存'])assert.ok(searchHelp(helpEntries,query,'terms','overview').some(entry=>entry.id.startsWith('cache')));
  for (const [action, page] of [['계정', 'accounts'], ['사용량 조회 켜기', 'accounts'], ['CLI 다시 찾기', 'settings'], ['재접속', 'sessions']]) {
    for (const locale of ['ko', 'en', 'zh-CN'] as const) {
      const query = translate(action, locale);
      assert.equal(searchHelp(helpEntries, query, 'all', 'overview')[0]?.page, page, query);
    }
  }
  for (const locale of ['ko', 'en', 'zh-CN'] as const) {
    assert.equal(searchHelp(helpEntries, translate('파일 복원됨', locale), 'all', 'sessions')[0]?.id, 'codex-deletion');
    assert.ok(searchHelp(helpEntries, translate('결과 미확인', locale), 'all', 'sessions').some(entry => entry.id === 'codex-deletion'));
  }
  assert.equal(searchHelp(helpEntries,'ＣＬＩ','terms','usage')[0].id,'cli');
  assert.ok(searchHelp(helpEntries,'계정 미확인','all','overview').some(entry=>entry.id==='historical-usage'));
  assert.ok(searchHelp(helpEntries,'account','topics','usage').every(entry=>entry.type==='topic'));
  assert.deepEqual(searchHelp(helpEntries,'zzzz-no-such-feature','all','settings'),[]);
});

test('app-owned CLI statusline stays English while preserving account and project text', () => {
  const data={workspace:{current_dir:'/내 프로젝트'},context_window:{remaining_percentage:80}},account='내 계정';
  const line=stripVTControlCharacters(formatStatusline(data,account,Date.now(),'plain'));
  assert.match(line,/Context 80% left/);assert.ok(line.includes(account)&&line.includes('/내 프로젝트'));
  assert.equal(localizeMessage('90분','en'),'90 min');
});

test('direct catalog lookups and normalized terminology translate consistently across locales', () => {
  const storageError = '앱이 실행되는 동안 state.json이 교체되거나 변경되었습니다. 현재 파일을 보존하고 앱을 다시 시작하세요.';
  assert.match(localizeMessage(storageError, 'en'), /state\.json.*restart/i);
  assert.match(localizeMessage(storageError, 'zh-CN'), /state\.json.*重启/);
  assert.equal(localizeMessage('조회 실패', 'en'), 'Check failed');
  assert.equal(localizeMessage('Check failed', 'ko'), '조회 실패');
  assert.equal(localizeMessage('세션 시작이 취소되었습니다.', 'en'), 'Session start was canceled.');
  assert.equal(localizeMessage('Session start was canceled.', 'ko'), '세션 시작이 취소되었습니다.');
  assert.match(translate('{0} 계정 사용', 'en', ['Work']), /Work/);
  assert.equal(translate('화면을 불러오고 있습니다.', 'en'), 'Loading view…');
});

test('split per-locale catalogs share identical keys, clean terminology, and collision-free reverse templates', () => {
  const enKeys = Object.keys(enMessages);
  const zhKeys = Object.keys(zhMessages);
  assert.deepEqual(enKeys, zhKeys);
  assert.deepEqual(Object.keys(messages), enKeys);

  const slots = (value: string) => [...new Set(value.match(/\{\d+\}/g) || [])].sort();
  const enExact = new Map<string, string[]>();
  const zhExact = new Map<string, string[]>();
  const enTemplates = new Map<string, string[]>();
  const zhTemplates = new Map<string, string[]>();

  for (const key of enKeys) {
    const en = enMessages[key];
    const zh = zhMessages[key];
    assert.ok(en.trim(), `empty en value for ${key}`);
    assert.ok(zh.trim(), `empty zh-CN value for ${key}`);
    assert.deepEqual(slots(en), slots(key), `slot mismatch in en for ${key}`);
    assert.deepEqual(slots(zh), slots(key), `slot mismatch in zh-CN for ${key}`);

    assert.equal(/\bkickoff\b/i.test(en), false, `English jargon "kickoff" found in ${key}`);
    assert.equal(/\btray\b/i.test(en), false, `Non-macOS "tray" found in en for ${key}`);
    assert.equal(zh.includes('你'), false, `Informal "你" found in zh-CN for ${key}`);
    assert.equal(zh.includes('托盘'), false, `Non-macOS "托盘" found in zh-CN for ${key}`);
    assert.equal(/[「」]/.test(zh), false, `Non-standard quotes found in zh-CN for ${key}`);
    assert.equal(/\btoken\b/i.test(zh), false, `Untranslated "token" found in zh-CN for ${key}`);
    assert.equal(/\bjournal\b/i.test(zh), false, `Untranslated "journal" found in zh-CN for ${key}`);
    assert.equal(zh.includes('例外'), false, `Inconsistent "例外" found in zh-CN for ${key}`);
    assert.equal(zh.includes('文件夹'), false, `Inconsistent "文件夹" found in zh-CN for ${key}`);
    assert.equal(zh.includes('提供商'), false, `Inconsistent "提供商" found in zh-CN for ${key}`);

    const enBucket = /\{\d+\}/.test(en) ? enTemplates : enExact;
    const zhBucket = /\{\d+\}/.test(zh) ? zhTemplates : zhExact;
    enBucket.set(en, [...(enBucket.get(en) ?? []), key]);
    zhBucket.set(zh, [...(zhBucket.get(zh) ?? []), key]);
  }

  assert.deepEqual([...enTemplates.entries()].filter(([, keys]) => keys.length > 1), []);
  assert.deepEqual([...zhTemplates.entries()].filter(([, keys]) => keys.length > 1), []);

  // Intentional short UI label synonyms (buttons/badges) are bounded explicitly;
  // sentences and new keys must never introduce reverse-index collisions.
  const allowedShortEn = new Set([
    'Archive', 'Blocked', 'By account', 'By device', 'Failed', 'From',
    'Later', 'Off', 'Paused', 'Reconnect', 'Sign in', 'Stopped',
  ]);
  const allowedShortZh = new Set([
    '受阻', '已停止', '已暂停', '归档', '按设备', '按账号',
    '确认结果', '稍后', '部分完成', '重新连接',
  ]);
  assert.deepEqual(
    [...enExact.entries()].filter(([value, keys]) => keys.length > 1 && !allowedShortEn.has(value)),
    [],
  );
  assert.deepEqual(
    [...zhExact.entries()].filter(([value, keys]) => keys.length > 1 && !allowedShortZh.has(value)),
    [],
  );
});

test('renderer i18n, runtime, and help content do not statically import full message catalogs or zod', () => {
  const staticImports = (path: string) => {
    const file = ts.createSourceFile(path, readFileSync(path, 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
    const specifiers: string[] = [];
    for (const stmt of file.statements) {
      if (ts.isImportDeclaration(stmt) && ts.isStringLiteral(stmt.moduleSpecifier)) {
        specifiers.push(stmt.moduleSpecifier.text);
      }
    }
    return specifiers;
  };

  for (const path of ['src/i18n/index.ts', 'shared/localization-runtime.ts', 'src/help-content.ts']) {
    const imports = staticImports(path);
    for (const specifier of imports) {
      assert.equal(/(?:^|\/)messages(?:-en|-zh)?(?:\.ts)?$/.test(specifier), false, `${path} statically imports ${specifier}`);
      assert.equal(/(?:^|\/)localization(?:\.ts)?$/.test(specifier), false, `${path} statically imports ${specifier}`);
      assert.equal(/(?:^|\/)locale(?:\.ts)?$/.test(specifier), false, `${path} statically imports ${specifier}`);
      assert.equal(specifier === 'zod', false, `${path} statically imports zod`);
    }
  }

  const i18nSource = readFileSync('src/i18n/index.ts', 'utf8');
  assert.match(i18nSource, /import\(['"]\.\.\/\.\.\/shared\/messages-en['"]\)/);
  assert.match(i18nSource, /import\(['"]\.\.\/\.\.\/shared\/messages-zh['"]\)/);

  for (const [key, value] of Object.entries(helpActionLabels)) {
    assert.deepEqual(value, messages[key], `helpActionLabels drift for ${key}`);
    assert.equal(/\btoken\b/i.test(value[1]), false, `Untranslated "token" found in helpActionLabels zh-CN for ${key}`);
  }

  for (const entry of helpEntries) {
    const zhFields = entry.type === 'topic'
      ? [entry.title['zh-CN'], entry.summary['zh-CN'], entry.steps['zh-CN'], entry.result['zh-CN'], entry.troubleshooting['zh-CN']]
      : [entry.title['zh-CN'], entry.summary['zh-CN']];
    for (const field of zhFields) {
      assert.equal(/\btoken\b/i.test(field), false, `Untranslated "token" found in src/help-content.ts zh-CN for ${entry.id}`);
    }
  }
});

test('main-process Korean error strings in controller, application, launcher, and terminal-routing are translated in all locales', () => {
  const hangul = /[가-힣]/;
  const checkErrorExpression = (
    expr: ts.Expression,
    path: string,
    file: ts.SourceFile,
    missing: string[],
    stringConsts: Map<string, string>,
  ) => {
    if (ts.isStringLiteral(expr) || ts.isNoSubstitutionTemplateLiteral(expr)) {
      if (hangul.test(expr.text) && !Object.hasOwn(messages, expr.text) && localizeMessage(expr.text, 'en') === expr.text) {
        const line = file.getLineAndCharacterOfPosition(expr.getStart()).line + 1;
        missing.push(`${path}:${line}: ${expr.text}`);
      }
    } else if (ts.isIdentifier(expr) && stringConsts.has(expr.text)) {
      const value = stringConsts.get(expr.text)!;
      if (hangul.test(value) && !Object.hasOwn(messages, value) && localizeMessage(value, 'en') === value) {
        const line = file.getLineAndCharacterOfPosition(expr.getStart()).line + 1;
        missing.push(`${path}:${line}: ${value}`);
      }
    } else if (ts.isCallExpression(expr) && ts.isIdentifier(expr.expression) && expr.expression.text === 'launcherText' && expr.arguments[0]) {
      checkErrorExpression(expr.arguments[0], path, file, missing, stringConsts);
    } else if (ts.isTemplateExpression(expr)) {
      let template = expr.head.text;
      expr.templateSpans.forEach((span, index) => { template += `{${index}}${span.literal.text}`; });
      if (hangul.test(template) && !Object.hasOwn(messages, template)) {
        const line = file.getLineAndCharacterOfPosition(expr.getStart()).line + 1;
        missing.push(`${path}:${line}: ${template}`);
      }
    } else if (ts.isConditionalExpression(expr)) {
      checkErrorExpression(expr.whenTrue, path, file, missing, stringConsts);
      checkErrorExpression(expr.whenFalse, path, file, missing, stringConsts);
    }
  };

  const missing: string[] = [];
  for (const path of ['electron/controller.ts', 'electron/application.ts', 'electron/launcher.ts', 'electron/terminal-routing.ts']) {
    const file = ts.createSourceFile(path, readFileSync(path, 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
    const stringConsts = new Map<string, string>();
    const collectConsts = (node: ts.Node) => {
      if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer
        && (ts.isStringLiteral(node.initializer) || ts.isNoSubstitutionTemplateLiteral(node.initializer))) {
        stringConsts.set(node.name.text, node.initializer.text);
      }
      ts.forEachChild(node, collectConsts);
    };
    collectConsts(file);
    const visit = (node: ts.Node) => {
      if ((ts.isNewExpression(node) || ts.isCallExpression(node)) && ts.isIdentifier(node.expression)) {
        if ((node.expression.text === 'Error' || node.expression.text === 'InvalidRouteError') && node.arguments?.[0]) {
          checkErrorExpression(node.arguments[0], path, file, missing, stringConsts);
        } else if (node.expression.text === 'AggregateError' && node.arguments?.[1]) {
          checkErrorExpression(node.arguments[1], path, file, missing, stringConsts);
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(file);
  }
  assert.deepEqual(missing, []);

  // Spot-check newly registered main-process and Chromium error strings across locales.
  const samples = [
    'CLI 연결 분리가 시작되었습니다. 독립 CLI 명령을 사용하거나 분리를 완료하세요.',
    '계정별 웹 창을 열려면 Chrome·Brave·Arc·Edge 등 Chromium 기반 브라우저를 설치하세요.',
    'CLI 전환 또는 진행 중인 작업의 종료를 확인하지 못했습니다.',
    '스킬 연결 적용 결과를 확인하지 못했습니다.',
  ];
  for (const sample of samples) {
    assert.equal(hangul.test(localizeMessage(sample, 'en')), false, sample);
    assert.equal(hangul.test(localizeMessage(sample, 'zh-CN')), false, sample);
    assert.equal(localizeMessage(localizeMessage(sample, 'en'), 'ko'), sample);
  }
  const formatted = translate('{0} 실행을 확인하지 못했습니다 ({1}).', 'en', ['Chrome', 'ENOENT']);
  assert.equal(formatted, 'Could not verify launching Chrome (ENOENT).');
  assert.equal(localizeMessage(formatted, 'ko'), 'Chrome 실행을 확인하지 못했습니다 (ENOENT).');
});

test('dynamic locale loading, I18nProvider, date formatters, plurals, and 5-hour help work across locales', async () => {
  try {
    assert.equal(isLocaleLoaded('ko'), true);
    await ensureLocaleLoaded('ko');
    await ensureLocaleLoaded('en');
    await ensureLocaleLoaded('zh-CN');
    assert.equal(isLocaleLoaded('en'), true);
    assert.equal(isLocaleLoaded('zh-CN'), true);

    setLocale('en');
    assert.equal(rendererT('검색 결과 {0}개', [1]), '1 result');
    assert.equal(rendererT('검색 결과 {0}개', [2]), '2 results');
    assert.equal(rendererT('실행 중인 작업 {0}개', [1]), '1 active session');
    assert.equal(rendererT('실행 중인 작업 {0}개', [3]), '3 active sessions');
    assert.equal(rendererT('종료된 세션 {0}개를 보관했습니다.', [1]), 'Archived 1 ended session.');
    assert.equal(localizeMessage('Archived 1 ended session.', 'ko'), '종료된 세션 1개를 보관했습니다.');
    assert.equal(localizeMessage('Archived 1 ended session.', 'zh-CN'), '已归档 1 个已结束会话。');
    assert.equal(rendererT('{0}개 로그인 계정 · {1}대 기기', [1, 2]), '1 login account · 2 devices');
    assert.equal(rendererT('구독 갱신 D-{0}', [1]), 'Renews in 1 day');
    assert.equal(rendererT('구독 갱신 D-{0}', [5]), 'Renews in 5 days');
    assert.equal(rendererT('{0} 남음', ['20%']), '20% left');
    assert.equal(rendererT('리셋권 {0}개', [1]), '1 credit');
    assert.equal(rendererT('리셋권 {0}개', [2]), '2 credits');
    assert.equal(rendererT('{0}개 항목', [1]), '1 item');
    assert.equal(rendererT('{0}개 항목', [4]), '4 items');
    assert.equal(rendererT('대상 세션 {0}개', [1]), '1 session to remove');
    assert.equal(rendererT('대상 세션 {0}개', [3]), '3 sessions to remove');
    assert.equal(rendererT('{0} / {1}개 계정', [1, 1]), '1 of 1 account');
    assert.equal(rendererT('{0} / {1}개 계정', [2, 5]), '2 of 5 accounts');
    assert.equal(rendererT('Codex 리셋권 1개의 유효기간이 하루 이내로 남았습니다.'), 'A Codex reset credit expires within one day.');
    assert.equal(rendererT('Codex 리셋권 1개를'), 'one Codex reset credit');
    assert.equal(rendererT('D-{0}', [5]), '5d left');
    assert.equal(rendererT('빠른 이동'), 'Quick jump');
    assert.equal(rendererT('주간 잔여 적은 순'), 'Least weekly quota left');
    assert.equal(formatChartDate('2026-12-14'), 'Dec 14');
    assert.equal(formatPlural(1, '계정 {0}개', '{0} account', '{0} accounts', '{0} 个账号'), '1 account');
    assert.equal(formatPlural(2, '계정 {0}개', '{0} account', '{0} accounts', '{0} 个账号'), '2 accounts');
    assert.equal(formatPlural(0, '계정 {0}개', '{0} account', '{0} accounts', '{0} 个账号'), '0 accounts');

    const Probe = () => {
      const i18n = useI18n();
      return createElement('span', null, `${i18n.locale}:${i18n.t('오류 닫기')}`);
    };
    assert.equal(
      renderToStaticMarkup(createElement(I18nProvider, { locale: 'en', children: createElement(Probe) })),
      '<span>en:Dismiss error</span>',
    );

    setLocale('zh-CN');
    assert.equal(rendererT('{0} 남음', ['20%']), '剩余 20%');
    assert.equal(rendererT('D-{0}', [5]), '5 天后续订');
    assert.equal(rendererT('{0}분 남음', [5]), '剩余 5 分钟');
    assert.equal(rendererT('주간 잔여 적은 순'), '周剩余额度从低到高');
    assert.equal(rendererT('Codex 리셋권 1개의 유효기간이 하루 이내로 남았습니다.'), '1 张 Codex 重置券将在一天内过期。');
    assert.equal(formatChartDate('2026-12-14'), '12/14');
    assert.equal(formatPlural(3, '계정 {0}개', '{0} account', '{0} accounts', '{0} 个账号'), '3 个账号');

    setLocale('ko');
    assert.equal(rendererT('D-{0}', [5]), 'D-5');
    assert.equal(formatChartDate('2026-12-14'), '12. 14.');

    const sampleMs = Date.UTC(2026, 11, 14, 19, 58, 30);
    for (const locale of ['en', 'ko', 'zh-CN'] as const) {
      setLocale(locale);
      assert.ok(formatCompactResetTime(sampleMs).length > 0);
      assert.ok(formatShortDateTime(sampleMs, 'UTC').length > 0);
      assert.ok(formatFullDateTime(sampleMs, 'UTC').length > 0);
    }
    setLocale('en');
    assert.doesNotMatch(formatFullDateTime(sampleMs, 'UTC'), /\b07:/);

    const overview = helpTopics.find(topic => topic.id === 'overview')!;
    assert.match(overview.summary.en, /5-hour/);
    assert.match(overview.summary['zh-CN'], /5 小时/);
    assert.match(overview.summary.ko, /5시간/);
    assert.equal(searchHelp(helpEntries, '5시간', 'all', 'overview')[0]?.id, 'overview');
  } finally {
    setLocale('en');
  }
});

test('singularization, localization LRU cache, formatter caches, and macOS/label copy stay consistent', async () => {
  try {
    await ensureLocaleLoaded('en');
    await ensureLocaleLoaded('zh-CN');

    setLocale('en');
    assert.equal(rendererT('서버 리셋권 {0}개 · 수동 메모 {1}개', [1, 1]), '1 server credit · 1 manual note');
    assert.equal(rendererT('서버 리셋권 {0}개 · 수동 메모 {1}개', [2, 3]), '2 server credits · 3 manual notes');
    assert.equal(localizeMessage('1 server credit · 1 manual note', 'ko'), '서버 리셋권 1개 · 수동 메모 1개');
    assert.equal(localizeMessage('1 server credit · 1 manual note', 'zh-CN'), '服务器重置券 1 · 手动备注 1');
    assert.equal(rendererT('리셋권 수동 메모 {0}개 · 알림 {1}개 · 자동 개시 설정', [1, 1]), '1 manual credit note · 1 notification · Automatic start settings');
    assert.equal(rendererT('{0} / {1}개 기록', [1, 1]), '1 of 1 record');
    assert.equal(rendererT('{0} / {1}개 기록', [2, 5]), '2 of 5 records');
    assert.equal(rendererT('진행 중인 {0}개 계정은 건너뛰었습니다.', [1]), 'Skipped 1 busy account.');
    assert.equal(rendererT('진행 중인 {0}개 계정은 건너뛰었습니다.', [3]), 'Skipped 3 busy accounts.');
    assert.equal(rendererT('잔량 미확인 {0}개', [2]), '2 unverified');
    assert.equal(rendererT('단위: USD / 100만 토큰'), 'Unit: USD / 1M tokens');
    assert.equal(rendererT('종료됨'), 'Ended');
    assert.match(rendererT('먼저 ‘여러 기기 연결 사용’을 켜고 저장하세요.'), /“Enable device connections”/);
    assert.match(rendererT('{0}개 기록은 실행 계정을 확인하지 못했습니다. 대화 복사·과거 기록을 현재 선택 계정의 사용량으로 바꾸지 않습니다.', [1]), /1 record could not be matched to an execution account/);

    setLocale('zh-CN');
    assert.equal(rendererT('잔량 미확인 {0}개', [2]), '2 个未确认');
    assert.match(rendererT('연동을 켠 뒤 아래 ‘현재 터미널 설정 명령 복사’ 버튼으로 명령을 복사해 붙여넣으면 됩니다.'), /“复制当前终端设置命令”/);
    assert.equal(/\btoken\b/i.test(rendererT('단위: USD / 100만 토큰')), false);

    // LRU cache: repeated lookups return consistent values, evict past 512 entries, and clear on catalog replacement.
    for (let i = 0; i < 600; i++) {
      const text = `External provider error #${i}`;
      assert.equal(localizeMessageWithCatalog(text, 'en'), text);
    }
    assert.equal(localizeMessageWithCatalog('종료됨', 'en'), 'Ended');
    assert.equal(localizeMessageWithCatalog('종료됨', 'en'), 'Ended');
    const customEn = { ...enMessages, '종료됨': 'Finished-override' };
    try {
      registerLocaleCatalog('en', customEn);
      assert.equal(localizeMessageWithCatalog('종료됨', 'en'), 'Finished-override');
    } finally {
      registerLocaleCatalog('en', enMessages);
    }
    assert.equal(localizeMessageWithCatalog('종료됨', 'en'), 'Ended');

    // WeakMap fast path returns the same formatter/collator instance for constant options and separates locales/zones.
    setLocale('en');
    const dateOpts: Intl.DateTimeFormatOptions = { month: 'short', day: 'numeric', timeZone: 'UTC' };
    const fmt1 = cachedDateFormat(dateOpts);
    const fmt2 = cachedDateFormat(dateOpts);
    assert.equal(fmt1, fmt2);
    const fmtFresh = cachedDateFormat({ month: 'short', day: 'numeric', timeZone: 'UTC' });
    assert.equal(fmt1, fmtFresh);
    const fmtOtherZone = cachedDateFormat({ month: 'short', day: 'numeric', timeZone: 'Asia/Seoul' });
    assert.notEqual(fmt1, fmtOtherZone);

    const collOpts: Intl.CollatorOptions = { sensitivity: 'base' };
    const col1 = cachedCollator(collOpts);
    const col2 = cachedCollator(collOpts);
    assert.equal(col1, col2);
    setLocale('ko');
    const colKo = cachedCollator(collOpts);
    assert.notEqual(col1, colKo);

    for (const entry of helpEntries) {
      const enFields = entry.type === 'topic'
        ? [entry.title.en, entry.summary.en, entry.steps.en, entry.result.en, entry.troubleshooting.en]
        : [entry.title.en, entry.summary.en];
      const zhFields = entry.type === 'topic'
        ? [entry.title['zh-CN'], entry.summary['zh-CN'], entry.steps['zh-CN'], entry.result['zh-CN'], entry.troubleshooting['zh-CN']]
        : [entry.title['zh-CN'], entry.summary['zh-CN']];
      const koFields = entry.type === 'topic'
        ? [entry.title.ko, entry.summary.ko, entry.steps.ko, entry.result.ko, entry.troubleshooting.ko]
        : [entry.title.ko, entry.summary.ko];
      for (const field of enFields) assert.equal(/\btray\b/i.test(field), false, `tray in help en: ${entry.id}`);
      for (const field of zhFields) assert.equal(field.includes('托盘'), false, `托盘 in help zh-CN: ${entry.id}`);
      for (const field of koFields) assert.equal(field.includes('트레이'), false, `트레이 in help ko: ${entry.id}`);
    }
  } finally {
    setLocale('en');
  }
});
