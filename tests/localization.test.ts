import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, writeFileSync, fsyncSync } from 'node:fs';
import { join } from 'node:path';
import ts from 'typescript';
import { translate, localizeMessage } from '../shared/localization';
import { localizeMessageWithCatalog, registerLocaleCatalog } from '../shared/localization-runtime';
import { messages } from '../shared/messages';
import { enMessages } from '../shared/messages-en';
import { zhMessages } from '../shared/messages-zh';
import { removalIssues, removalNotice } from '../shared/account-removal';
import { localeSchema } from '../shared/locale';
import { systemLocale } from '../shared/locale-info';
import { formatStatusline } from '../electron/cli-presentation';
import { stripVTControlCharacters } from 'node:util';
import { explained, failureDetail } from '../electron/operation-error';
import { Store } from '../electron/store';
import { Controller, commandSchema } from '../electron/controller';
import type { StateFileOperations } from '../electron/state-file';
import { readStoredState, temporary } from './helpers';
import { helpActionLabels, helpEntries, helpTopics } from '../src/help-content';
import { searchHelp } from '../src/help-search';
import {
  cachedCollator,
  cachedDateFormat,
  ensureLocaleLoaded,
  formatChartDate,
  formatCompactResetTime,
  formatFullDateTime,
  formatShortDateTime,
  isLocaleLoaded,
  setLocale,
  t as rendererT,
} from '../src/i18n';

test('a first installation uses the language of the Mac, or English without a translation', t => {
  for (const [tag, expected] of [['ko-KR', 'ko'], ['zh-Hans-CN', 'zh-CN'], ['zh-Hant-TW', 'zh-CN'], ['en-US', 'en'], ['ja-JP', 'en'], [undefined, 'en']] as const) assert.equal(systemLocale(tag), expected, tag);
  const root = temporary(t);
  new Store(root, {}, 'ko');
  assert.equal(readStoredState(root).settings.language, 'ko');
  assert.equal(new Store(root, {}, 'zh-CN').state.settings.language, 'ko', 'a saved language is kept');
});

test('legacy Korean state retains its language', t => {
  const root = temporary(t), store = new Store(root);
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

test('activity details translate each cause and leave work names, provider output and paths as they are', () => {
  const changed = '대화 또는 설정 파일의 경로·내용·보존 기록을 확인하지 못했습니다. 변경 여부를 계정 폴더에서 확인하세요.', tooMany = '대화 파일이 너무 많습니다.';
  const denied = "EACCES: permission denied, open '/tmp/설정'";
  const nested = new Error(changed, { cause: explained(tooMany, new Error(denied)) });
  for (const to of ['en', 'zh-CN'] as const) {
    const [first, second] = [changed, tooMany].map(text => localizeMessage(text, to));
    assert.doesNotMatch(first + second, /[가-힣]/);
    assert.equal(localizeMessage(failureDetail(nested), to), `${first}\n${second} (${denied})`);
    // Names can equal an app label, contain the separator or fail for a reason that the app did not write.
    for (const name of ['work', '설정', '샌드박스', 'fix: 권한 모드', '정리했나?']) {
      assert.equal(localizeMessage(`${name}: ${changed}`, to), `${name}: ${first}`);
      const lines = (a: string, b: string) => [`${name}: ${denied}`, `other: ${a}`, `${name}: ${b} (${denied})`, '설정'].join('\n');
      assert.equal(localizeMessage(lines(changed, tooMany), to), lines(first, second));
      assert.equal(localizeMessage(lines(first, second), 'ko'), lines(changed, tooMany));
    }
    assert.equal(localizeMessage('work: 설정', to), 'work: 설정');
  }
});

const savedByEarlierVersions = [
  '보관된 작업을 복원한 뒤 다시 접속하세요.',
  '세션은 실행 중이지만 상태 저장에 문제가 있습니다. 터미널과 저장 위치를 확인하세요.',
  '세션 시작이 취소되었습니다.',
  '앱 종료 중에는 세션 작업을 시작할 수 없습니다.',
  '세션 등록 정보가 변경되었습니다.',
  '세션을 찾을 수 없습니다.',
  '세션 재접속 또는 계정 전환 중입니다. 잠시 기다려 주세요.',
  '세션의 현재 실행을 확인하지 못했습니다. 전환을 다시 시도하세요.',
  '세션의 실행 상태가 변경되었습니다. 전환을 다시 시도하세요.',
  'CLI가 종료되었습니다. 세션 종료 처리가 끝날 때까지 잠시 기다려 주세요.',
  '세션 종료를 확인하지 못했습니다. 터미널에서 직접 종료해 주세요.',
  '이미 실행 중이거나 전환 중인 세션입니다.',
  '세션 실행이 변경되었습니다.',
  '세션 실행이 변경됐습니다. 대화 준비 결과를 반영하지 않았습니다.',
  '소유 세션의 종료를 확인하지 못했습니다. 기존 작업 기록을 보존했습니다.',
  '일부 소유 세션의 종료를 확인하지 못했습니다.',
  '{0}의 입력 상태를 확인하지 못했습니다. 열린 메뉴를 닫고 입력 줄을 비운 뒤 새 질문을 보내면 응답이 끝난 뒤 전환할 수 있습니다. 세션을 종료한 뒤 재접속해도 됩니다.',
];

test('failures that an earlier version saved in its own words are still translated', () => {
  for (const saved of savedByEarlierVersions.map(text => text.replace('{0}', 'shop'))) for (const to of ['en', 'zh-CN'] as const) {
    const shown = localizeMessage(saved, to);
    assert.doesNotMatch(shown, /[가-힣]/, saved);
    if (!saved.startsWith('shop')) assert.equal(localizeMessage(`shop: ${saved}`, to), `shop: ${shown}`);
    assert.equal(localizeMessage(shown, 'ko'), saved);
  }
});

test('one word names work, and one names the menu bar, in every language', () => {
  // The app starts work. A provider keeps its own conversations as sessions, and Claude runs background tasks of its own.
  const providerSession = /같은 (?:Claude )?세션|해당 세션|세션 기록의|대상 세션 폴더/;
  const otherJob = /Claude 작업|대화 (?:준비 )?작업|Codex Goal|원장 작업|^사용량을 쓸 수 있습니다\. 멈추려면/;
  const texts = Object.keys(enMessages).filter(key => !savedByEarlierVersions.includes(key))
    .map(key => ({ key, ko: key, en: enMessages[key], zh: zhMessages[key] }));
  for (const entry of helpEntries) for (const field of Object.values(entry)) {
    if (field && typeof field === 'object' && 'zh-CN' in field) texts.push({ key: entry.id, ko: field.ko, en: field.en, zh: field['zh-CN'] });
  }
  for (const { key, ko, en, zh } of texts) {
    assert.doesNotMatch(ko, /트레이/, key);
    if (!providerSession.test(key)) {
      assert.doesNotMatch(ko.replace(/작업 세션|로그인 세션|세션 ID/g, ''), /세션/, key);
      assert.doesNotMatch(en.replace(/work sessions?|login session|session ID/gi, ''), /\bsessions?\b/i, key);
      assert.doesNotMatch(zh.replace(/工作会话|登录会话|会话 ID/g, ''), /会话/, key);
    }
    if (!otherJob.test(key)) {
      assert.doesNotMatch(en, /\btasks?\b/i, key);
      assert.doesNotMatch(zh, /任务/, key);
    }
  }
});

test('offline help supports each page, global multilingual search, term scopes, aliases and empty results', () => {
  assert.equal(new Set(helpTopics.map(topic=>topic.page)).size,8);
  assert.equal(new Set(helpEntries.map(entry=>entry.id)).size,helpEntries.length);
  for(const topic of helpTopics){const page=searchHelp(helpEntries,'','page',topic.page);assert.equal(page[0].id,topic.id);}
  for(const entry of helpEntries) for(const language of ['en','zh-CN','ko'] as const){assert.ok(entry.title[language]);assert.ok(entry.summary[language]);}
  for(const query of ['cache','캐시','缓存'])assert.ok(searchHelp(helpEntries,query,'terms','overview').some(entry=>entry.id.startsWith('cache')));
  for (const [action, page] of [['계정', 'accounts'], ['리셋 시각 지남', 'overview'], ['CLI 다시 찾기', 'settings'], ['재접속', 'sessions']]) {
    for (const locale of ['ko', 'en', 'zh-CN'] as const) {
      const query = translate(action, locale);
      assert.equal(searchHelp(helpEntries, query, 'all', 'overview')[0]?.page, page, query);
    }
  }
  for (const [topic, ...queries] of [
    ['accounts', '로그인이 필요합니다', '로그인 필요', 'sign-in required', 'signed out', '需要登录', '已退出登录'],
    ['overview', '인터넷', '네트워크', 'internet', 'network', 'offline', '网络', '断网'],
    ['sessions', '앱이 꺼짐', '대화가 갈라', '외장 디스크', 'app quit', 'crash', 'external disk', 'diverged', '意外退出', '崩溃', '外置磁盘', '分叉'],
    ['settings', '가득', '디스크 가득', 'disk full', '磁盘已满'],
    ['no-short-limit', '5시간 한도 없음', '미제공', '5시간 한도', 'no 5-hour limit', 'not provided', '无 5 小时额度', '未提供'],
  ]) for (const query of queries) assert.ok(searchHelp(helpEntries, query, 'all', 'overview').some(entry => entry.id === topic), query);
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
  assert.equal(localizeMessage('작업 시작이 취소되었습니다.', 'en'), 'Starting the work was canceled.');
  assert.equal(localizeMessage('Starting the work was canceled.', 'ko'), '작업 시작이 취소되었습니다.');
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

test('every Korean message in the app is translated in all locales', () => {
  const hangul = /[가-힣]/, han = /\p{Script=Han}/u;
  // Korean text that is never shown as is.
  const internal = new Set([
    'SwapDesk 종료 대기 시간이 초과되어 강제 종료합니다.', // developer log
    '7 로그인', // sessionDisplayName translates the suffix
    '$1[숨김]$3', // replacement pattern of a redaction
    '계정은 등록됐지만', '계정 상세에서 공통 파일 충돌을 확인', '공통 CLI 설정에서 사용할 값을 고르세요', // searched for, not displayed
    '한국어', 'Language / 语言 / 언어',
  ]);
  // ProfilePermissions translates the name and the value separately.
  const translatedInParts = /^(?:샌드박스|네트워크 프록시): /;
  const files = ['electron', 'shared', 'src'].flatMap(folder => readdirSync(folder)
    .filter(name => /\.tsx?$/.test(name) && !/^(?:messages|localization|help-content)/.test(name)).map(name => join(folder, name)))
    .map(path => ts.createSourceFile(path, readFileSync(path, 'utf8'), ts.ScriptTarget.Latest, true));
  const isText = (node: ts.Node): node is ts.Expression => ts.isStringLiteralLike(node) || ts.isTemplateExpression(node);
  // Values assigned to a name in its file, or exported under it from another one.
  const assigned = new Map<string, ts.Expression[]>();
  const assign = (key: string, value: ts.Expression) => assigned.set(key, [...assigned.get(key) ?? [], value]);
  const { AmpersandAmpersandToken: and, BarBarToken: or, QuestionQuestionToken: nullish, PlusToken: plus, EqualsToken, BarBarEqualsToken } = ts.SyntaxKind;
  const collect = (node: ts.Node) => {
    const file = node.getSourceFile().fileName;
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
      assign(`${file} ${node.name.text}`, node.initializer);
      if (isText(node.initializer) && ts.getCombinedModifierFlags(node) & ts.ModifierFlags.Export) assign(node.name.text, node.initializer);
    } else if (ts.isBinaryExpression(node) && ts.isIdentifier(node.left) && [EqualsToken, BarBarEqualsToken].includes(node.operatorToken.kind)) {
      assign(`${file} ${node.left.text}`, node.right);
    }
    ts.forEachChild(node, collect);
  };
  files.forEach(collect);
  // Every text an expression can produce. An unknown value reads as 7.
  const texts = (node: ts.Expression, seen: readonly string[] = []): string[] => {
    if (ts.isParenthesizedExpression(node)) return texts(node.expression, seen);
    if (ts.isStringLiteralLike(node)) return [node.text];
    if (ts.isTemplateExpression(node)) return node.templateSpans.reduce((heads, span) =>
      heads.flatMap(head => texts(span.expression, seen).map(value => head + value + span.literal.text)), [node.head.text]);
    if (ts.isConditionalExpression(node)) return [...texts(node.whenTrue, seen), ...texts(node.whenFalse, seen)];
    if (ts.isBinaryExpression(node)) {
      const kind = node.operatorToken.kind, right = () => texts(node.right, seen);
      if (kind === and) return ['', ...right()];
      if (kind === or || kind === nullish) return [...texts(node.left, seen), ...right()];
      if (kind === plus) return texts(node.left, seen).flatMap(left => right().map(value => left + value));
    }
    if (ts.isIdentifier(node) && !seen.includes(node.text)) {
      const values = assigned.get(`${node.getSourceFile().fileName} ${node.text}`) ?? assigned.get(node.text) ?? [];
      const known = values.flatMap(value => texts(value, [...seen, node.text])).filter(value => hangul.test(value));
      if (known.length) return [...new Set(known)];
    }
    return ['7'];
  };
  const missing = new Set<string>();
  const check = (node: ts.Node, values: string[]) => {
    for (const value of values) if (hangul.test(value) && !internal.has(value) && !translatedInParts.test(value) &&
        (['en', 'zh-CN'] as const).some(locale => hangul.test(localizeMessage(value, locale)))) {
      const file = node.getSourceFile();
      missing.add(`${file.fileName}:${file.getLineAndCharacterOfPosition(node.getStart()).line + 1}: ${value}`);
    }
  };
  const visit = (node: ts.Node) => {
    if (ts.isJsxText(node)) check(node, [node.text.trim()]);
    else if (isText(node) || ts.isBinaryExpression(node) && node.operatorToken.kind === plus) {
      const { parent } = node;
      const siblings: readonly ts.Node[] = ts.isCallExpression(parent) ? parent.arguments : ts.isArrayLiteralExpression(parent) ? parent.elements
        : ts.isPropertyAssignment(parent) ? parent.parent.properties.map(item => ts.isPropertyAssignment(item) ? item.initializer : item) : [];
      const next = siblings.slice(siblings.indexOf(node) + 1).map(item => item.getText());
      // Written with its own English and Chinese text beside it.
      if (next.length > 1 && !hangul.test(next[0]) && han.test(next[1]) && !hangul.test(next[1])) return;
      if (!(ts.isCallExpression(parent) && parent.expression.getText() === 't')) check(node, texts(node as ts.Expression));
      if (isText(node) && !ts.isTemplateExpression(node)) return;
      // A nested text is part of this one unless a function produces it.
      const inside = (child: ts.Node) => { if (ts.isCallExpression(child)) visit(child); else ts.forEachChild(child, inside); };
      ts.forEachChild(node, inside);
      return;
    }
    ts.forEachChild(node, visit);
  };
  files.forEach(visit);
  assert.deepEqual([...missing], []);

  // Spot-check newly registered main-process and Chromium error strings across locales.
  const samples = [
    'CLI 연결 분리가 시작되었습니다. 독립 CLI 명령을 사용하거나 분리를 완료하세요.',
    '계정별 웹 창을 열려면 Chrome·Brave·Arc·Edge 등 Chromium 기반 브라우저를 설치하세요.',
    'CLI 전환 또는 진행 중인 작업의 종료를 확인하지 못했습니다.',
    '스킬 공유 설정을 적용하지 못했습니다. ‘CLI 표시와 스킬’에서 이유를 확인하세요. 계정: Work',
  ];
  for (const sample of samples) {
    assert.equal(hangul.test(localizeMessage(sample, 'en')), false, sample);
    assert.equal(hangul.test(localizeMessage(sample, 'zh-CN')), false, sample);
    assert.equal(localizeMessage(localizeMessage(sample, 'en'), 'ko'), sample);
  }
  // Two messages in one: a next step, or a reason after a complete sentence.
  for (const joined of [
    '대화의 프로젝트 폴더가 일치하지 않습니다. 계정 상세에서 ‘대화 이어가기 명령 복사’로 원본 대화를 선택하세요. 이어가지 않으려면 ‘새 작업’을 시작하세요.',
    '설정은 저장됐지만 적용을 완료하지 못했습니다. 설정을 다시 저장해 재시도하세요. 등록한 계정 폴더를 확인할 수 없습니다.',
  ]) {
    const chinese = localizeMessage(localizeMessage(joined, 'en'), 'zh-CN');
    assert.doesNotMatch(chinese, /[가-힣A-Za-z]{12}/);
    assert.equal(localizeMessage(chinese, 'ko'), joined);
  }
  assert.equal(localizeMessage('GPT-6 주간 · 주간', 'en'), 'GPT-6 주간 · Weekly');
  const formatted = translate('{0} 실행을 확인하지 못했습니다 ({1}).', 'en', ['Chrome', 'ENOENT']);
  assert.equal(formatted, 'Could not verify launching Chrome (ENOENT).');
  assert.equal(localizeMessage(formatted, 'ko'), 'Chrome 실행을 확인하지 못했습니다 (ENOENT).');
});

test('dynamic locale loading, date formatters, plurals, and 5-hour help work across locales', async () => {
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
    assert.equal(rendererT('실행 중인 작업 {0}개', [1]), 'Running work: 1');
    assert.equal(rendererT('종료된 작업 {0}개를 보관했습니다.', [1]), 'Archived ended work: 1');
    assert.equal(localizeMessage('Archived ended work: 1', 'ko'), '종료된 작업 1개를 보관했습니다.');
    assert.equal(localizeMessage('Archived ended work: 1', 'zh-CN'), '已归档 1 项已结束工作。');
    assert.equal(rendererT('{0}개 로그인 계정 · {1}대 기기', [1, 2]), '1 login account · 2 devices');
    assert.equal(rendererT('구독 갱신 D-{0}', [1]), 'Renews in 1 day');
    assert.equal(rendererT('구독 갱신 D-{0}', [5]), 'Renews in 5 days');
    assert.equal(rendererT('{0} 남음', ['20%']), '20% left');
    assert.equal(rendererT('리셋권 {0}개', [1]), '1 credit');
    assert.equal(rendererT('리셋권 {0}개', [2]), '2 credits');
    assert.equal(rendererT('{0}개 항목', [1]), '1 item');
    assert.equal(rendererT('{0}개 항목', [4]), '4 items');
    assert.equal(rendererT('정리 대상 {0}개', [3]), 'To remove: 3');
    assert.equal(rendererT('{0} / {1}개 계정', [1, 1]), '1 of 1 account');
    assert.equal(rendererT('{0} / {1}개 계정', [2, 5]), '2 of 5 accounts');
    assert.equal(rendererT('Codex 리셋권 1개의 유효기간이 하루 이내로 남았습니다.'), 'A Codex reset credit expires within one day.');
    assert.equal(rendererT('Codex 리셋권 1개를'), 'one Codex reset credit');
    assert.equal(rendererT('D-{0}', [5]), '5d left');
    assert.equal(rendererT('빠른 이동'), 'Quick jump');
    assert.equal(rendererT('주간 잔여 적은 순'), 'Least weekly quota left');
    assert.equal(formatChartDate('2026-12-14'), 'Dec 14');

    setLocale('zh-CN');
    assert.equal(rendererT('{0} 남음', ['20%']), '剩余 20%');
    assert.equal(rendererT('D-{0}', [5]), '5 天后续订');
    assert.equal(rendererT('{0}분 남음', [5]), '剩余 5 分钟');
    assert.equal(rendererT('주간 잔여 적은 순'), '周剩余额度从低到高');
    assert.equal(rendererT('Codex 리셋권 1개의 유효기간이 하루 이내로 남았습니다.'), '1 张 Codex 重置券将在一天内过期。');
    assert.equal(formatChartDate('2026-12-14'), '12/14');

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
      for (const field of enFields) assert.equal(/\btray\b/i.test(field), false, `tray in help en: ${entry.id}`);
      for (const field of zhFields) assert.equal(field.includes('托盘'), false, `托盘 in help zh-CN: ${entry.id}`);
    }
  } finally {
    setLocale('en');
  }
});
