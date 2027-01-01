import { test } from 'node:test';
import assert from 'node:assert/strict';
import { backupReminderStatus, normalizeDataSafetySettings, BACKUP_REMINDER } from '../js/core.js';

const DAY = 86400000;
const NOW = new Date(2026, 11, 20, 12, 0, 0).getTime();

test('從未備份：>=20 項提醒，<20 項不提醒', () => {
  assert.equal(backupReminderStatus({ now: NOW, totalItems: 19 }).show, false);
  const r = backupReminderStatus({ now: NOW, totalItems: 20 });
  assert.equal(r.show, true);
  assert.equal(r.reason, 'never');
});

test('沒有資料不提醒', () => {
  assert.equal(backupReminderStatus({ now: NOW, totalItems: 0 }).show, false);
  assert.equal(backupReminderStatus({ now: NOW, totalItems: 0, lastBackupAt: NOW - 99 * DAY }).show, false);
});

test('超過 14 天未備份提醒；剛好 14 天不提醒', () => {
  const base = { now: NOW, totalItems: 5, lastBackupItemCount: 5 };
  assert.equal(backupReminderStatus({ ...base, lastBackupAt: NOW - 14 * DAY }).show, false);
  const r = backupReminderStatus({ ...base, lastBackupAt: NOW - 14 * DAY - 1 });
  assert.equal(r.show, true);
  assert.equal(r.reason, 'stale');
  assert.equal(r.daysSinceBackup, 14);
});

test('備份後新增 >=50 項提醒（即使才備份不久）', () => {
  const base = { now: NOW, lastBackupAt: NOW - DAY, lastBackupItemCount: 100 };
  assert.equal(backupReminderStatus({ ...base, totalItems: 149 }).show, false);
  const r = backupReminderStatus({ ...base, totalItems: 150 });
  assert.equal(r.show, true);
  assert.equal(r.reason, 'many-new');
  assert.equal(r.newItems, 50);
});

test('刪掉項目不算新增（newItems 不為負）', () => {
  const r = backupReminderStatus({ now: NOW, totalItems: 10, lastBackupAt: NOW - DAY, lastBackupItemCount: 100 });
  assert.equal(r.show, false);
  assert.equal(r.newItems, 0);
});

test('稍後提醒期間不顯示，過期後恢復', () => {
  const base = { now: NOW, totalItems: 30 };
  assert.equal(backupReminderStatus({ ...base, snoozedUntil: NOW + 3 * DAY }).show, false);
  assert.equal(backupReminderStatus({ ...base, snoozedUntil: NOW - 1 }).show, true);
});

test('關閉提醒開關後永不顯示', () => {
  assert.equal(backupReminderStatus({ now: NOW, totalItems: 999, enabled: false }).show, false);
});

test('normalizeDataSafetySettings：舊設定補預設、壞值清掉', () => {
  assert.deepEqual(normalizeDataSafetySettings(undefined), {
    backupReminderEnabled: true, lastBackupAt: null, lastBackupItemCount: 0,
    backupReminderSnoozedUntil: null, transferNoticeDismissed: false,
  });
  const r = normalizeDataSafetySettings({
    backupReminderEnabled: false, lastBackupAt: NOW, lastBackupItemCount: 42.9,
    backupReminderSnoozedUntil: 'x', transferNoticeDismissed: true,
  });
  assert.equal(r.backupReminderEnabled, false);
  assert.equal(r.lastBackupAt, NOW);
  assert.equal(r.lastBackupItemCount, 42);
  assert.equal(r.backupReminderSnoozedUntil, null);
  assert.equal(r.transferNoticeDismissed, true);
});

test('門檻常數符合規格', () => {
  assert.deepEqual({ ...BACKUP_REMINDER }, { staleDays: 14, newItems: 50, neverItems: 20, snoozeDays: 3 });
});
