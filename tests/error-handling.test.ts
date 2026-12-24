import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, lstatSync, mkdirSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import ts from 'typescript';
import { directoryIdentity } from '../electron/file-publication';
import { failureDetail, operationError } from '../electron/operation-error';
import { StatePublicationError } from '../electron/state-file';
import { directoryVolumeIdentity } from '../electron/volume-identity';
import { localizeMessage } from '../shared/localization';
import { temporary } from './helpers';

// Handlers that drop an error without saying which failure they expect. Existing ones were each reviewed.
const reviewed: Record<string, number> = JSON.parse(readFileSync('tests/fixtures/dropped-errors.json', 'utf8'));

function droppedErrors(path: string) {
  const text = readFileSync(path, 'utf8'), file = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true, path.endsWith('x') ? ts.ScriptKind.TSX : ts.ScriptKind.TS), lines = text.split('\n'), found: number[] = [];
  const uses = (node: ts.Node, name: string): boolean => ts.isIdentifier(node) && node.text === name || !!ts.forEachChild(node, child => uses(child, name) || undefined);
  const check = (handler: ts.Node, body: ts.Node, error?: ts.BindingName) => {
    if (error && (!ts.isIdentifier(error) || uses(body, error.text))) return;
    if (/\bthrow\b|\breject\(/.test(body.getText(file))) return;
    const start = file.getLineAndCharacterOfPosition(handler.getStart(file)).line, end = file.getLineAndCharacterOfPosition(body.getEnd());
    const explained = /\/[/*]/.test(text.slice(body.getFullStart(), body.getEnd())) || /^\s*\/\//.test(lines[start - 1] ?? '') || /\/[/*]/.test(lines[end.line].slice(end.character));
    if (!explained) found.push(start + 1);
  };
  const visit = (node: ts.Node) => {
    if (ts.isCatchClause(node)) check(node, node.block, node.variableDeclaration?.name);
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === 'catch') {
      const handler = node.arguments[0];
      if (handler && (ts.isArrowFunction(handler) || ts.isFunctionExpression(handler))) check(handler, handler.body, handler.parameters[0]?.name);
    }
    ts.forEachChild(node, visit);
  };
  visit(file); return found;
}

test('new code does not drop an error without naming the failure it expects', () => {
  const files = ['electron', 'shared', 'src'].flatMap(root => readdirSync(root, { recursive: true, encoding: 'utf8' }).map(name => join(root, name))).filter(path => /\.tsx?$/.test(path) && !path.endsWith('.d.ts'));
  const added = files.flatMap(path => { const found = droppedErrors(path), allowed = reviewed[path] ?? 0; return found.length > allowed ? [`${path}: ${found.length} (reviewed ${allowed}), lines ${found.join(', ')}`] : []; });
  assert.deepEqual(added, [], 'Handle or report the error, or state the expected failure in a comment beside the handler.');
});

test('a denied folder, a full disk and an unopened database name the cause, and details keep the original error', t => {
  if (process.getuid?.() === 0) return t.skip('root can read every folder');
  const root = temporary(t, async () => chmodSync(closed, 0o700)), closed = join(root, 'closed'), file = join(closed, '.credentials.json');
  mkdirSync(closed); const identity = directoryIdentity(closed); chmodSync(closed, 0);
  const caught = (run: () => unknown) => { try { run(); } catch (error) { return error; } return assert.fail('expected a failure'); };
  const denied = `파일이나 폴더를 열 권한이 없습니다. 권한을 확인한 뒤 다시 시도하세요. 위치: `;
  for (const [run, path] of [[() => lstatSync(file), file], [() => directoryVolumeIdentity(identity), closed], [() => directoryVolumeIdentity(identity, join(root, 'missing-helper')), closed]] as const) {
    const error = caught(run);
    assert.equal(operationError(error).message, denied + path);
    assert.match(failureDetail(error), new RegExp(`^${denied}.*\\nEACCES: permission denied, `));
  }
  const full = 'ENOSPC: no space left on device', noSpace = '디스크에 남은 공간이 없습니다. 공간을 확보한 뒤 다시 시도하세요.';
  const write = Object.assign(new Error(`${full}, write`), { code: 'ENOSPC' });
  for (const error of [write, new StatePublicationError('not-published', write), new StatePublicationError('not-published', new AggregateError([write, new Error('cleanup')], write.message))]) {
    assert.equal(operationError(error).message, noSpace);
    assert.match(failureDetail(error), new RegExp(`^${noSpace}\\n${full}, write`));
  }
  // The temporary name changes on every attempt, so the same failure would read as a new one.
  assert.equal(operationError(Object.assign(new Error(full), { code: 'ENOSPC', path: '/private/tmp/swapdesk-cli-capability-cRusNh' })).message, `${noSpace} 위치: /private/tmp`);
  assert.equal(operationError(caught(() => new DatabaseSync(join(root, 'none', 'usage.db')))).message, '저장된 기록 파일을 열지 못했습니다. 디스크에 남은 공간과 폴더 권한을 확인한 뒤 다시 시도하세요.');
  const failing = '디스크에서 읽거나 쓰지 못했습니다. 디스크의 연결과 상태를 확인한 뒤 다시 시도하세요.', readOnly = '읽기 전용 디스크라 저장할 수 없습니다. 디스크의 연결과 상태를 확인한 뒤 다시 시도하세요.';
  for (const [code, message] of [['EIO', failing], ['EROFS', readOnly]] as const) {
    const error = Object.assign(new Error(`${code}: original, fsync`), { code });
    assert.equal(operationError(new StatePublicationError('not-published', error)).message, message);
    assert.match(failureDetail(error), new RegExp(`\\n${code}: original, fsync$`));
    assert.equal(operationError(Object.assign(error, { path: '/Volumes/Work/data/state.json.1.tmp' })).message, `${message} 위치: /Volumes/Work/data`);
    for (const locale of ['en', 'zh-CN'] as const) assert.doesNotMatch(localizeMessage(operationError(error).message, locale), /[가-힣]/);
  }
  const unwritten = Object.assign(new Error('disk I/O error'), { code: 'ERR_SQLITE_ERROR', errcode: 778 });
  assert.equal(operationError(unwritten).message, '기록 파일을 읽거나 쓰지 못했습니다. 디스크에 남은 공간과 연결을 확인한 뒤 다시 시도하세요.');
  assert.match(failureDetail(unwritten), /\ndisk I\/O error$/);
  // Other errors, and a message that only mentions a code, stay as they are.
  assert.equal(operationError(new Error(`${full}, reported by a CLI`)).message, `${full}, reported by a CLI`);
  assert.equal(operationError(caught(() => lstatSync(join(root, 'none')))).message, `ENOENT: no such file or directory, lstat '${join(root, 'none')}'`);
});
