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
import { errorMessage } from '../electron/system-error';
import { damagedSettingsRecord } from '../electron/profile-settings';
import { localeSchema } from '../shared/locale';
import { systemLocale } from '../shared/locale-info';
import { formatStatusline } from '../electron/cli-presentation';
import { stripVTControlCharacters } from 'node:util';
import { explained, failureDetail } from '../electron/operation-error';
import { Store } from '../electron/store';
import { Controller, commandSchema } from '../electron/controller';
import type { StateFileOperations } from '../electron/state-file';
import { readStoredState, temporary } from './helpers';
import { helpActionLabels, helpEntries, helpTexts, helpTopics } from '../src/help-content';
import { searchHelp } from '../src/help-search';
import {
  cachedCollator,
  cachedDateFormat,
  ensureLocaleLoaded,
  formatChartDate,
  formatDate,
  formatDayRange,
  formatCompactResetTime,
  formatFullDateTime,
  formatLastUsed,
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
  for (const key of ['{0} 설정 위치로 이동', '{0}의 유효기간이 하루 이내로 남았습니다.', '서버 리셋권 {0}개 · 메모 {1}개']) {
    for (const from of languages) for (const to of languages) {
      assert.equal(localizeMessage(translate(key, from, values), to), translate(key, to, values));
    }
  }
  assert.equal(localizeMessage('기타분', 'en'), '기타분');
});

test('account removal notices translate known steps while keeping provider output and filenames verbatim', () => {
  const action = '등록한 폴더를 확인할 수 없어 스킬 연결을 보존했습니다.';
  for (const detail of ['설정', '/fixture/설정', 'External: 프로젝트 이름', 'Provider said no. 설정']) {
    const notice = [removalNotice, removalIssues.cli, detail, removalIssues.skills, action].join('\n');
    const english = localizeMessage(notice, 'en');
    assert.equal(english, [translate(removalNotice, 'en'), translate(removalIssues.cli, 'en'), detail,
      translate(removalIssues.skills, 'en'), translate(action, 'en')].join('\n'));
    assert.equal(localizeMessage(localizeMessage(english, 'zh-CN'), 'ko'), notice);
  }
  const record = '/fixture/설정/cli-settings.json', damaged = [removalNotice, removalIssues.cli, damagedSettingsRecord(record)].join('\n');
  for (const language of ['en', 'zh-CN'] as const) {
    const shown = localizeMessage(damaged, language); assert.doesNotMatch(shown.replace(record, ''), /[가-힣]/); assert.ok(shown.includes(record));
    assert.equal(localizeMessage(shown, 'ko'), damaged);
    // The reason also says what to do, whichever part of the cleanup failed.
    for (const code of ['ENOSPC', 'EACCES', 'EIO', 'EROFS']) {
      const reason = errorMessage(Object.assign(new Error(code), { code, path: '/fixture/state.json' }));
      const failed = [removalNotice, removalIssues.cli, reason, removalIssues.skills, reason].join('\n'), text = localizeMessage(failed, language);
      assert.doesNotMatch(text, /[가-힣]/); assert.equal(localizeMessage(text, 'ko'), failed);
    }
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
  'Claude 대화 ID를 확인할 수 없습니다. 계정 상세에서 원본 대화를 선택하세요.',
  'Claude 원본 대화의 프로필 위치를 확인할 수 없습니다. 계정 상세에서 원본을 선택하세요.',
  '같은 Claude 세션의 기록이 갈라졌습니다. 계정 상세에서 원본을 확인하세요.',
  'Claude 원본 대화가 이 계정 폴더 밖에 있습니다. 계정 상세에서 원본을 확인하세요.',
  'Claude 원본 대화의 파일과 계정 폴더를 확인할 수 없습니다. 계정 상세에서 원본을 확인하세요.',
  'Claude 원본 대화 기록을 찾지 못했습니다. 계정 상세에서 대화를 선택하거나 새 작업을 시작하세요.',
  '작업의 실행 이력을 저장하지 못했습니다. 사용량 화면에서 저장 위치를 확인하세요.',
  '보관된 작업을 복원한 뒤 다시 접속하세요.',
  '세션은 실행 중이지만 상태 저장에 문제가 있습니다. 터미널과 저장 위치를 확인하세요.',
  '세션 시작이 취소되었습니다.',
  '앱 종료 중에는 세션 작업을 시작할 수 없습니다.',
  '세션 등록 정보가 변경되었습니다.',
  '세션을 찾을 수 없습니다.',
  '세션 재접속 또는 계정 전환 중입니다. 잠시 기다려 주세요.',
  '작업 재접속 또는 계정 전환 중입니다. 잠시 기다려 주세요.',
  'CLI 재접속을 확인하지 못했습니다. 터미널을 확인한 뒤 복구하세요.',
  '저장된 위치에서 원본 대화 파일을 찾을 수 없습니다. 파일을 원래 위치에 복원한 뒤 재접속하세요. 작업 기록이 필요 없으면 ‘목록에서 제거’를 선택하세요. 대화 파일: {0}',
  '이 터미널은 다른 작업 ‘{0}’의 대화를 열었습니다. 여기서 한 질문은 이 작업에 연결되지 않으므로 재접속하면 이어지지 않습니다. 두 작업에서 함께 질문하면 기록이 갈라질 수 있으니 이 작업을 종료한 뒤 그 작업에서 계속하세요.',
  '이 터미널은 이 작업에서 시작하지 않은 대화를 열었습니다. 여기서 한 질문은 이 작업에 연결되지 않으므로 재접속하면 이어지지 않습니다. 이어가려면 이 작업을 종료한 뒤 계정 상세에서 ‘대화 이어가기 명령 복사’로 그 대화를 여세요.',
  '대화 파일이 바뀌었거나 읽을 수 없어 작업 상태를 확인하지 못했습니다. 터미널에서 작업을 확인하세요. 종료한 뒤 재접속하면 다시 확인합니다.',
  '기존 프로젝트 폴더가 원래 위치에 없습니다. 대화는 남아 있습니다. 디스크를 연결하거나 폴더를 복원한 뒤 다시 시도하세요. 폴더를 옮겼다면 종료된 작업에서 재접속이나 다른 계정으로 전환을 누른 뒤 ‘새 위치 고르기’로 새 폴더를 고르세요.',
  '작업은 종료됐지만 마지막 대화를 확인하지 못했습니다. 재접속하면 다시 확인합니다.',
  '{0}의 입력 상태를 확인하지 못했습니다. 열린 메뉴를 닫고 입력 줄을 비운 뒤 새 질문을 보내면 응답이 끝난 뒤 전환할 수 있습니다. 작업을 종료한 뒤 재접속해도 됩니다.',
  '{0}의 작업 완료를 확인하지 못했습니다. 터미널에서 입력과 작업 상태를 확인하거나 종료 후 재접속하세요.',
  '{0}의 대화를 현재 계정의 Claude가 백그라운드에서 실행하고 있습니다. 작업을 열거나 재접속해 대화에 /stop을 입력한 뒤 전환하세요.',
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
  '로그인은 완료됐지만 기본 계정을 저장하지 못했습니다. 기본 계정을 직접 선택해 주세요. {0}',
  '로그인은 완료됐지만 기본 계정을 선택하지 못했습니다.',
  '기본 Codex 계정의 대화 폴더가 일부만 연결되어 있습니다. 계정 추가에서 현재 기본 CLI 계정 연결을 선택하고 계정 상세에서 공통 파일 충돌을 확인한 뒤 연결을 완료하세요.',
  '기본 계정은 원래 CLI에서 로그인합니다. 터미널에서 로그인한 뒤 ‘계정 상태 다시 확인’을 누르세요.',
  '터미널 실행 방식 기록을 읽지 못해 새 CLI가 SwapDesk 계정 대신 기본 계정으로 실행됩니다. 아래 파일을 다른 폴더로 옮긴 뒤 터미널 기본 계정을 다시 선택하세요. {0}',
  '연결한 기본 CLI 폴더를 확인할 수 없습니다. 계정 설정을 확인하세요.',
  '기본 CLI 폴더의 권한은 직접 변경하세요.',
  '기본 CLI 스킬 연결을 보존하려면 독립 저장소의 이동 기록을 먼저 확인하세요.',
  '기본 CLI 실행 파일이 변경되었습니다. 원본을 보존하고 터미널 연동을 복구하세요.',
  '기본 CLI 실행 파일이 변경되었습니다. 원본을 보존하고 터미널 연동을 확인하세요.',
  '기본 CLI 실행 모드가 켜져 있습니다. 새 기본 CLI 명령을 실행하거나 SwapDesk 터미널 연동을 다시 켜세요.',
  '터미널 연동에서 ‘기본 CLI로 돌아가기’를 눌러 새 터미널의 실행 방식을 확인하세요.',
  '계정을 등록했습니다.',
  '등록한 계정과 현재 로그인 계정이 다릅니다. 원래 계정으로 다시 로그인하거나 새 계정으로 등록하세요.',
  '등록한 계정({0})과 현재 로그인 계정({1})이 다릅니다. 원래 계정으로 다시 로그인하거나 새 계정으로 등록하세요.',
  '등록한 계정({0})과 현재 로그인 계정이 다릅니다. 원래 계정으로 다시 로그인하거나 새 계정으로 등록하세요.',
  '등록한 계정과 현재 로그인 계정({0})이 다릅니다. 원래 계정으로 다시 로그인하거나 새 계정으로 등록하세요.',
  '이메일({0})은 같지만 계정 ID나 작업 공간이 등록한 계정과 다릅니다. 원래 작업 공간으로 다시 로그인하거나 새 계정으로 등록하세요.',
  '이메일은 같지만 등록한 조직({0})이 아니라 다른 조직({1})으로 로그인했습니다. 등록한 조직으로 다시 로그인하세요. 다른 조직을 쓰려면 새 계정으로 등록하세요.',
  '수동 등록한 리셋권을 찾을 수 없습니다.',
  '등록한 계정과 현재 Claude 로그인 계정이 다릅니다. SwapDesk에서 계정을 확인하세요.',
  '공유할 CLI 설정을 읽을 수 없습니다. 원본을 보존했습니다.',
  'CLI 설정을 읽을 수 없어 연결을 해제하지 않았습니다. 현재 파일을 확인하세요.',
  'CLI 설정 형식이 올바르지 않습니다. 현재 파일을 보존했습니다.',
  '공통 CLI 설정을 읽을 수 없습니다. 원본을 보존했습니다.',
  'Claude 화면 설정을 읽을 수 없습니다. 원본을 보존했습니다.',
  '스킬 폴더에 순환 연결이 있습니다. 현재 연결을 보존했습니다.',
  '같은 ID의 대화 기록이 여러 곳에 있습니다. 두 원본을 보존했습니다.',
  '공통 저장소에 같은 ID의 대화가 여러 개 있습니다. 원본을 보존했습니다.',
  '셸 설정에서 연동 뒤에 실행 경로가 바뀝니다. 해당 셸에 연동을 다시 적용하고 새 터미널에서 실행 경로를 확인하세요.',
  '사용량 원장 파일이 손상됐습니다. 원본을 보존한 뒤 확인하세요.',
  'Claude 대화 기록의 형식이 올바르지 않습니다. 원본은 변경하지 않았습니다.',
  'Claude 대화 기록이 작성 중이거나 완전하지 않습니다. 기존 CLI를 종료한 뒤 다시 실행하세요.',
  'Claude 대화 기록의 UTF-8 인코딩이 올바르지 않습니다. 원본은 변경하지 않았습니다.',
  'Claude 프로젝트 기록에 연결된 폴더가 있습니다. 탐색을 완료하지 못했습니다.',
  '프로필 설정을 읽을 수 없습니다. 기존 설정 파일을 확인하세요.',
  '프로필 설정은 객체여야 합니다.',
  '공통 설정 기록을 읽을 수 없습니다. 파일을 보존한 뒤 상태 폴더에서 확인하세요.',
  'Codex 대화 기록의 형식이 올바르지 않습니다. 원본은 변경하지 않았습니다.',
  '대화 기록이 작성 중이거나 완전하지 않습니다. 기존 CLI를 종료한 뒤 다시 실행하세요.',
  '선택 계정에 같은 ID의 대화 파일이 여러 개 있습니다. 원본을 보존하기 위해 재개를 중단했습니다.',
  '대화 폴더에 링크가 있습니다. 원본 탐색을 완료하지 못했습니다.',
  '선택 계정에 같은 ID의 다른 대화 파일이 있습니다. 원본을 보존하기 위해 전환을 중단했습니다.',
  '기본 CLI 폴더가 없습니다. 새 계정을 추가해 주세요.',
  '기본 CLI 폴더({0})가 링크이거나 일반 폴더가 아니어서 연결할 수 없습니다. 실제 폴더로 바꾼 뒤 다시 연결하거나, 새 계정을 추가해 로그인하세요.',
  '이미 연결한 기본 계정입니다.',
  '계정은 등록됐지만 후속 연결을 완료하지 못했습니다. {0}',
  '같은 서비스의 계정 처리 또는 작업 준비가 진행 중입니다. 잠시 기다려 주세요.',
  '대화 작업 보존 기록을 읽을 수 없습니다. 원본을 확인하세요.',
  '대화 작업 보존 기록을 확인하세요. 자동 재개를 중지했습니다.',
  '상대 기기가 현황을 공유할 수 없습니다. 해당 기기의 ‘고급 설정 · 여러 기기 연결’에서 원인을 확인하세요.',
  '다음 리셋 시각이 필요합니다. 사용량을 새로고침하거나 첫 개시를 실행하세요.',
  '파일 보존 기록을 읽을 수 없습니다. 계정 폴더의 원본을 확인하세요.',
  '프로필 폴더 등록 기록이 손상되었습니다. 기록을 보존하세요.',
  '프로필 폴더 등록 기록이 손상되었습니다. 기록을 보존하고 새 프로필을 사용하세요.',
  '설정 파일을 수정할 수 없습니다. 프로필 폴더와 파일을 확인하세요.',
  '현재 프로필의 설정 형식이 올바르지 않습니다. 기존 파일을 확인하세요.',
  '기본 CLI로 돌리지 못했습니다.',
  '앱을 다시 열면 새 터미널이 관리 계정으로 실행될 수 있습니다. 앱을 열어 터미널 연동에서 기본 CLI로 돌아가기를 다시 선택하세요.',
  '대상 연결이 이미 게시되었습니다. 복구 화면에서 연결을 확인하세요.',
  '기본 {0} 기록의 폴더를 확인하지 못해 수집에서 제외했습니다.',
  '기본 CLI 실행에는 독립 swapdesk-native 명령이 필요합니다.',
  '독립 기본 CLI 실행기가 런처를 대체하지 못했습니다.',
  '공유할 폴더에 별도 연결이 있습니다: {0}. 기존 연결을 보존했습니다.',
  '별도로 연결한 {0} 폴더를 보존했습니다. 공통 작업 공간에 연결할 수 없습니다.',
  '확인한 뒤 폴더나 로그인이 바뀌어 연결하지 않았습니다. 표시된 계정을 확인하고 다시 등록하세요.',
  '만들 폴더의 이름이 바뀌어 등록하지 않았습니다. 표시된 폴더를 확인하고 다시 등록하세요.',
  '대화 준비 기록을 읽을 수 없습니다. 기록 폴더: {0}',
  '계정 전환 중입니다.',
  '터미널 복구 기록을 저장하지 못했습니다. 보존한 파일과 journal을 확인하세요.',
  '파일 저장 도구 실행을 시작하지 못했습니다.',
  '리셋권 사용은 확인됐지만 최신 잔량을 확인하지 못했습니다.',
  '사용량 구간이 계정당 {0}개를 넘어 이 기기의 현황을 공유할 수 없습니다. 로컬 계정은 계속 사용할 수 있습니다.',
  '현재 초기화할 수 있는 한도가 없습니다.',
  '이전 요청의 계정 ID와 이메일이 모두 없어 재전송할 수 없습니다. 앱 데이터와 로그인 폴더를 보존하고 제공자에게 사용 내역을 확인하세요. 내역 확인만으로 보류가 해제되지는 않습니다.',
  '제공자가 리셋권 사용을 확인했습니다. 저장 공간이 부족해 앱 기록이 최신 상태가 아닐 수 있습니다. 공간을 확보하고 앱을 다시 시작하세요. 보류 중이라면 새 요청을 만들지 말고 같은 요청 번호로만 확인하세요.',
  '제공자가 사용 가능한 리셋권이 없다고 응답했습니다. 저장 공간이 부족해 앱 기록이 최신 상태가 아닐 수 있습니다. 공간을 확보하고 앱을 다시 시작하세요. 보류 중인 요청은 같은 요청 번호로만 확인하세요.',
  '제공자가 초기화할 한도가 없다고 응답했습니다. 저장 공간이 부족해 앱 기록이 최신 상태가 아닐 수 있습니다. 공간을 확보하고 앱을 다시 시작하세요. 보류 중인 요청은 같은 요청 번호로만 확인하세요.',
  '제공자 로그인 상태나 사용량 조회를 완료하지 못했습니다. 잠시 후 다시 조회하세요.',
  '제공자 조회를 다시 확인한 뒤 자동 개시를 재시도합니다.',
  'Codex 지출 한도에 도달했습니다. 제공자에서 한도를 확인한 뒤 사용량을 새로고침하세요.',
  '같은 제공자의 대상 프로필이 필요합니다.',
  '제공자 사용량 응답 형식을 확인하지 못했습니다. 기존 사용량을 보존했습니다. 다시 조회하세요.',
  '저장 파일과 제공자 로그인 폴더는 보존됩니다. 저장 폴더에서 원본을 확인하거나 앱을 다시 시작하세요.',
  '제공자의 사용 허용 확인을 기다립니다.',
  '제공자 로그인 응답 형식을 확인하지 못했습니다. 다시 조회하세요.',
  '제공자 사용량 응답 형식을 확인하지 못했습니다. 다시 조회하세요.',
  '이전 요청에 작업 공간 ID가 없어 새 ID와 대조할 수 없습니다. 요청 당시의 로그인 폴더와 CLI 설정을 확인한 뒤 ‘계정만 조회’를 누르세요.',
  '제거한 Codex 계정의 대화 폴더가 일부만 연결되어 있습니다. 계정 추가의 ‘로그인 폴더’에서 이 폴더를 다시 연결하고 계정 상세에서 공통 파일 충돌을 확인한 뒤 연결을 완료하세요. 계정 폴더 {0}',
  '프로필 등록 기록이 변경되었습니다. 계정을 새로고침하세요.',
  '등록한 프로필 폴더를 다시 확인해야 합니다. 원본을 보존하고 계정을 새로고침하세요.',
  '다른 Claude 프로필과 키체인 저장소가 겹칩니다. 기존 로그인 정보와 폴더를 보존했습니다. 다른 이름의 새 프로필을 사용하세요.',
  '공통 작업 공간의 연결이 변경되었습니다. 기존 폴더를 보존했습니다. 직접 복원한 폴더라면 계정 상세에서 ‘로그인 폴더 다시 연결’을 열어 확인하세요.',
  'Claude 원본 대화가 프로필 폴더 밖에 있습니다.',
  '프로필의 설정 형식이 올바르지 않습니다. 기존 파일을 확인하세요.',
  '이 프로필의 Codex profile 선택자를 CLI에서 정리한 뒤 다시 적용하세요.',
  '프로필에 적용되지 않은 값이 있습니다. 다시 적용하거나 계정별 예외를 확인하세요.',
  '프로필 설정이 직접 변경되었습니다. 공통 설정에서 현재 값을 계정 예외로 유지하거나 원래 값으로 정리하세요.',
  '다른 저장소의 보관 대화에 현재 기록에 없는 내용이 있습니다. 원래 Codex 프로필에서 대화를 보관 해제한 뒤 다시 시도하세요. 보관 파일: {0}',
  '{0}: 프로필 연결을 확인하지 못해 수집에서 제외했습니다.',
  '같은 서비스의 프로필을 선택하세요.',
  '계정을 목록에서 제거했습니다. 로그인 폴더는 보존했습니다.',
  '대화 검사 대상이 요청한 프로필과 다릅니다.',
  '대화 저장 대상이 요청한 프로필과 다릅니다.',
  '이 계정 폴더의 파일시스템은 안전한 파일 교체를 지원하지 않습니다. 로컬 디스크의 프로필을 선택하세요.',
  '이 대화 또는 설정의 이전 저장이 중단됐거나 충돌했습니다. 계정 폴더의 보존 원본을 확인하고 원래 계정 또는 새 프로필에서 다시 시작하세요.',
  '보존된 원본에 다른 CLI가 내용을 추가했습니다. 두 기록을 확인하고 원래 계정 또는 새 프로필을 선택하세요.',
  '보존된 원본의 내용은 같지만 파일이 바뀌었습니다. 직접 복원한 폴더라면 계정 상세에서 ‘로그인 폴더 다시 연결’을 열어 확인하세요.',
  '프로필 등록 기록의 폴더가 변경되었습니다. 원본을 보존하고 앱을 다시 시작하세요.',
  '등록한 프로필 폴더를 확인할 수 없습니다. 새 프로필을 사용하세요.',
  '프로필 연결 확인 이후 폴더나 등록 정보가 변경됐습니다. 다시 확인하세요.',
  '프로필 등록 정보가 변경됐습니다. 다시 확인하세요.',
  '다른 계정과 같은 프로필 폴더입니다. 별도 프로필을 선택하세요.',
  '등록한 프로필 폴더가 변경되었습니다. 원본을 보존하세요. 직접 복원한 폴더라면 계정 상세에서 ‘로그인 폴더 다시 연결’을 열어 확인하세요.',
  '등록한 프로필 폴더가 변경되었습니다. 보존 원본을 확인하고 새 프로필을 사용하세요.',
  '프로필 복구 근거가 변경되었습니다. 등록 기록과 보존 원본을 확인하세요.',
  '프로필 보존 기록이 변경되었습니다. 원본을 확인하세요.',
  '이 프로필에는 가져올 실행 권한 설정이 없습니다.',
  '다른 프로필을 선택하세요.',
  '기존 프로필의 보존 기록을 확인해야 합니다.',
  '등록한 프로필 폴더가 변경되었습니다. 보존 원본을 확인하고 계정을 새로고침하세요.',
  '다른 계정과 같은 프로필 폴더이거나 현재 폴더가 변경되었습니다. 별도 프로필을 선택하세요.',
  '이전 실행 상태를 확인하지 못했습니다. 원장 상태를 확인하세요.',
  '한도 조회 이력을 저장하지 못했습니다. 원장 상태를 확인하세요.',
  '사용자 지정 sqlite_home에서는 Goal 자동 이전을 지원하지 않습니다. 원래 계정에서 재개하세요.',
  '이 계정의 Goal 선택이 끝나지 않았습니다. 원래 계정 폴더를 유지하고 계정 상세의 공통 파일 충돌 확인이나 기존 대화 재개에서 선택을 완료한 뒤 제거하세요.',
  '가장 최근 Goal이 있는 계정 폴더를 찾을 수 없습니다. 원래 계정을 연결한 뒤 재개하세요.',
  '대화가 참조하는 원본 기록 {0}에 서로 다른 내용이 있습니다. 참조 기록은 선택하거나 덮어쓰지 않았습니다. 원본 계정에서 재개하세요.',
  '사용량 원장 파일이 변경되었습니다. 원본을 보존한 뒤 확인하세요.',
  '사용량 원장을 업데이트하지 못했습니다. 기존 원장 파일을 보존하고 저장 공간과 잠금 상태를 확인한 뒤 다시 시도하세요.',
  '이 앱보다 새로운 사용량 원장입니다. 앱을 업데이트하세요.',
  '사용량 원장의 보조 파일이 변경되었습니다.',
  '사용량 원장의 저장 위치가 변경되었습니다. 원본을 보존하고 앱을 다시 시작하세요.',
  '이 가격 버전이 원장에 없습니다. 저장된 가격 버전을 선택하세요.',
  '사용량 기록을 읽지 못했습니다. 저장 위치와 원장 상태를 확인하세요.',
  '기기 분석 원장 작업이 종료됐습니다.',
  '기기 분석 원장의 현재 상태를 읽지 못했습니다.',
  '기기 분석 원장에 저장하지 못했습니다.',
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
  for (const entry of helpEntries) for (const field of helpTexts(entry)) texts.push({ key: entry.id, ko: field.ko, en: field.en, zh: field['zh-CN'] });
  for (const { key, ko, en, zh } of texts) {
    assert.doesNotMatch(ko, /트레이/, key);
    if (!providerSession.test(key)) {
      assert.doesNotMatch(ko.replace(/작업 세션|로그인 세션|세션 ID/g, ''), /세션/, key);
      assert.doesNotMatch(en.replace(/work sessions?|sign-in session|session ID/gi, ''), /\bsessions?\b/i, key);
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
  for (const [action, page] of [['계정', 'accounts'], ['리셋 시각 지남', 'overview'], ['CLI 다시 찾기', 'settings'], ['이어가기', 'sessions']]) {
    for (const locale of ['ko', 'en', 'zh-CN'] as const) {
      const query = translate(action, locale);
      assert.equal(searchHelp(helpEntries, query, 'all', 'overview')[0]?.page, page, query);
    }
  }
  for (const topic of helpTopics) for (const section of topic.sections) for (const heading of Object.values(section.title)) {
    assert.ok(searchHelp(helpEntries, heading, 'topics', 'overview').some(entry => entry.id === topic.id), heading);
  }
  for (const [topic, ...queries] of [
    ['accounts', '로그인이 필요합니다', '로그인 필요', 'sign-in required', 'signed out', '需要登录', '已退出登录'],
    ['overview', '인터넷', '네트워크', 'internet', 'network', 'offline', '网络', '断网'],
    ['sessions', '앱이 꺼짐', '대화가 갈라', '외장 디스크', 'app quit', 'crash', 'external disk', 'diverged', '意外退出', '崩溃', '外置磁盘', '分叉'],
    ['sessions', '계정 바꾸기', '한도가 다 찼어요', '이어하기', 'change account', 'limit reached', 'continue where I left off', '更换账号', '额度用完', '接着做'],
    ['accounts', '로그인이 안 돼요', '로그인이 안돼요', '로그아웃', "can't sign in", 'log out', 'sign out', '无法登录', '退出登录'],
    ['settings', 'CLI를 못 찾아요', '원래대로', 'cli not found', '找不到 CLI', '恢复原样'],
    ['disconnect', '원래대로', '恢复原样'],
    ['new-mac', '백업', 'backup', '备份'],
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
  assert.match(translate('{0} 계정으로 작업 가져오기', 'en', ['Work']), /Work/);
  assert.equal(translate('화면을 불러오고 있습니다.', 'en'), 'Loading view…');
});

test('a sentence that names a button or a setting uses the name that the same language shows', () => {
  const plain = (text: string) => text.toLowerCase().replace(/[.…:：]+$/, '').trim(), wrong: string[] = [];
  for (const [language, catalog] of [['en', enMessages], ['zh-CN', zhMessages]] as const) for (const [key, text] of Object.entries(catalog))
    for (const [, name] of key.matchAll(/‘([^’{}]+)’/g)) if (catalog[name] && !plain(text).includes(plain(catalog[name]))) wrong.push(`${language}: ${catalog[name]} ← ${text}`);
  assert.deepEqual(wrong, []);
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
    for (const field of helpTexts(entry)) {
      assert.equal(/\btoken\b/i.test(field['zh-CN']), false, `Untranslated "token" found in src/help-content.ts zh-CN for ${entry.id}`);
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
    '계정은 추가됐지만', '계정 상세에서 공통 파일 충돌을 확인', '공통 CLI 설정에서 사용할 값을 고르세요', // searched for, not displayed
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
    assert.equal(rendererT('{0}개 로그인 계정 · {1}대 기기', [1, 2]), '1 signed-in account · 2 devices');
    assert.equal(rendererT('구독 갱신 D-{0}', [1]), 'Renews in 1 day');
    assert.equal(rendererT('구독 갱신 D-{0}', [5]), 'Renews in 5 days');
    assert.equal(rendererT('{0} 남음', ['20%']), '20% left');
    assert.equal(rendererT('미사용 리셋권 메모 {0}개', [1]), '1 unused reset credit note');
    assert.equal(rendererT('미사용 리셋권 메모 {0}개', [2]), '2 unused reset credit notes');
    assert.equal(rendererT('{0}개 항목', [1]), '1 item');
    assert.equal(rendererT('{0}개 항목', [4]), '4 items');
    assert.equal(rendererT('정리 대상 {0}개', [3]), 'To remove: 3');
    assert.equal(rendererT('{0} / {1}개 계정', [1, 1]), '1 of 1 account');
    assert.equal(rendererT('{0} / {1}개 계정', [2, 5]), '2 of 5 accounts');
    assert.equal(rendererT('Codex 리셋권 1개의 유효기간이 하루 이내로 남았습니다.'), 'A Codex reset credit expires within one day.');
    assert.equal(rendererT('Codex 리셋권 1개를'), 'one Codex reset credit');
    assert.equal(rendererT('D-{0}', [5]), '5d left');
    assert.equal(rendererT('빠른 이동'), 'Quick jump');
    assert.equal(rendererT('주간 한도 적게 남은 순'), 'Weekly limit: least left');
    assert.equal(formatChartDate('2026-12-14'), 'Dec 14');

    setLocale('zh-CN');
    assert.equal(rendererT('{0} 남음', ['20%']), '剩余 20%');
    assert.equal(rendererT('D-{0}', [5]), '5 天后续订');
    assert.equal(rendererT('{0}분 남음', [5]), '剩余 5 分钟');
    assert.equal(rendererT('주간 한도 적게 남은 순'), '周剩余额度从低到高');
    assert.equal(rendererT('Codex 리셋권 1개의 유효기간이 하루 이내로 남았습니다.'), '1 张 Codex 重置券将在一天内过期。');
    assert.equal(formatChartDate('2026-12-14'), '12/14');

    setLocale('ko');
    assert.equal(rendererT('D-{0}', [5]), 'D-5');
    assert.equal(formatChartDate('2026-12-14'), '12. 14.');

    const sampleMs = Date.UTC(2026, 11, 14, 19, 58, 30);
    for (const locale of ['en', 'ko', 'zh-CN'] as const) {
      setLocale(locale);
      // Every form of one language uses the same clock.
      const clock = locale === 'en' ? /\b7:58(:30)?\sPM$/ : /\b19:58(:30)?$/;
      assert.match(formatShortDateTime(sampleMs, 'UTC'), clock);
      assert.match(formatFullDateTime(sampleMs, 'UTC'), clock);
      for (const text of [formatCompactResetTime(sampleMs), formatLastUsed(sampleMs, sampleMs)]) assert.equal(/[AP]M|오전|오후|[上下]午/.test(text), locale === 'en', text);
      // Every form with a date writes the month in the same way.
      for (const text of [formatShortDateTime(sampleMs, 'UTC'), formatFullDateTime(sampleMs, 'UTC'), formatCompactResetTime(sampleMs), formatChartDate('2026-12-14'), formatDate(sampleMs, 'UTC'),
        formatLastUsed(sampleMs, sampleMs + 400 * 86_400_000), formatDayRange(sampleMs, sampleMs + 86_400_000)]) assert.equal(/\bDec 1\d\b/.test(text), locale === 'en', text);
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
    assert.equal(rendererT('서버 리셋권 {0}개 · 메모 {1}개', [1, 1]), '1 server credit · 1 note');
    assert.equal(rendererT('서버 리셋권 {0}개 · 메모 {1}개', [2, 3]), '2 server credits · 3 notes');
    assert.equal(localizeMessage('1 server credit · 1 note', 'ko'), '서버 리셋권 1개 · 메모 1개');
    assert.equal(localizeMessage('1 server credit · 1 note', 'zh-CN'), '服务器重置券 1 · 备注 1');
    assert.equal(rendererT('리셋권 메모 {0}개 · 알림 {1}개 · 자동 개시 설정', [1, 1]), '1 reset credit note · 1 notification · Automatic start settings');
    assert.equal(rendererT('{0} / {1}개 기록', [1, 1]), '1 of 1 record');
    assert.equal(rendererT('{0} / {1}개 기록', [2, 5]), '2 of 5 records');
    assert.equal(rendererT('진행 중인 {0}개 계정은 건너뛰었습니다.', [1]), 'Skipped 1 busy account.');
    assert.equal(rendererT('진행 중인 {0}개 계정은 건너뛰었습니다.', [3]), 'Skipped 3 busy accounts.');
    assert.equal(rendererT('단위: USD / 100만 토큰'), 'Unit: USD / 1M tokens');
    assert.equal(rendererT('종료됨'), 'Ended');
    assert.match(rendererT('먼저 ‘여러 기기 연결 사용’을 켜고 저장하세요.'), /“Enable device connections”/);
    assert.match(rendererT('{0}개 기록은 실행 계정을 확인하지 못했습니다. 대화 복사·과거 기록을 현재 선택 계정의 사용량으로 바꾸지 않습니다.', [1]), /1 record could not be matched to an execution account/);

    setLocale('zh-CN');
    assert.match(rendererT('셸 설정 파일은 그대로 남으므로 분리한 뒤 ‘셸 연동만 제거’도 누르세요.'), /“仅移除 Shell 集成”/);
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
      for (const field of helpTexts(entry)) assert.equal(/\btray\b/i.test(field.en), false, `tray in help en: ${entry.id}`);
      for (const field of helpTexts(entry)) assert.equal(field['zh-CN'].includes('托盘'), false, `托盘 in help zh-CN: ${entry.id}`);
    }
  } finally {
    setLocale('en');
  }
});
