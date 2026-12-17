import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { expect } from '@playwright/test';

const button = (scope, name) => scope.getByRole('button', { name, exact: true });
const wait = { timeout: 15000 };

export async function storageSelection({ page, conversations, commands }) {
  const archive = conversations.make(120, { archived: true });
  const pin = conversations.make(65), recent = conversations.make(1);
  const unchanged = [pin, recent].map(item => readFileSync(item.path));
  await expect(page.getByRole('heading', { name: 'Dashboard.', exact: true })).toBeVisible(wait);
  await page.keyboard.press('Meta+3');
  const entry = button(page.locator('.session-notice'), 'Codex conversation storage');
  await entry.click();
  const dialog = page.getByRole('dialog');
  await dialog.locator('.cs-target').click();
  const rows = dialog.locator('.cs-entry');
  await expect(rows).toHaveCount(3);
  await expect(dialog).not.toContainText(/secret fixture content|never copy this prompt/);
  await expect(rows.locator('.cs-reason'), 'Fresh fixture conversations should all be eligible before protection').toHaveText(['', '', '']);
  await expect(rows.getByRole('checkbox', { disabled: false })).toHaveCount(3);
  const pinned = rows.filter({ hasText: pin.id.slice(-8) });
  await pinned.getByRole('button').click();
  await expect(pinned.getByRole('button')).toHaveText('Unprotect');
  await expect(pinned.getByRole('checkbox')).toBeDisabled();
  await dialog.locator('.cs-browser .cs-days input').fill('30');
  await expect(rows).toHaveCount(2);
  const archived = rows.filter({ hasText: archive.id.slice(-8) }).getByRole('checkbox');
  await expect(archived).toBeEnabled();
  await dialog.locator('.cs-browser .cs-line input').check();
  await expect(archived).toBeChecked();
  await expect(pinned.getByRole('checkbox')).not.toBeChecked();
  await button(dialog, 'Review deletion').click();
  const confirm = button(dialog, 'Delete permanently');
  await expect(confirm).toBeDisabled();
  await page.keyboard.press('Escape');
  assert.ok(existsSync(archive.path));
  assert.ok(!(await commands()).includes('codexStorage.delete'));
  await button(dialog, 'Review deletion').click();
  await dialog.locator('.checkbox-field input').check();
  await confirm.click();
  await expect(dialog.getByText('Deleted 1 · Skipped 0')).toBeVisible({ timeout: 30000 });
  assert.ok(!existsSync(archive.path));
  assert.deepEqual([pin, recent].map(item => readFileSync(item.path)), unchanged);
  assert.equal((await commands()).filter(type => type === 'codexStorage.delete').length, 1);
  await button(dialog, 'Scan again').click();
  await expect(rows).toHaveCount(2);
  await expect(pinned.getByRole('checkbox')).toBeDisabled();
  await page.keyboard.press('Escape');
  await expect(entry).toBeFocused();
  await page.keyboard.press('Meta+k');
  const search = dialog.getByRole('combobox');
  for (const query of ['용량 정리', '磁盘 清理', 'disk space cleanup', '디스크 정리', 'delete old chats',
    '清理对话', '删除聊天', '磁盘清理', '清理磁盘', '删除对话', '오래된 코덱스 대화']) {
    await search.fill(query);
    await expect(dialog.getByRole('option', { selected: true })).toContainText('Codex conversation storage');
  }
  await page.keyboard.press('Enter');
  await expect(dialog.locator('.cs-target')).toHaveCount(1);
  await page.keyboard.press('Escape');
  await expect(entry).toBeFocused();
  return { archive, recent, pin, unchanged };
}
