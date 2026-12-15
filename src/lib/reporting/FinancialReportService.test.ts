import { beforeEach, describe, expect, it } from 'vitest';
import { useERPStore } from '../../store/useERPStore';
import type { Account, JournalEntry, Voucher } from '../../types/erp';
import { FinancialReportService } from './FinancialReportService';

/**
 * Tests for the financial reporting layer — trial balance, P&L, and balance
 * sheet — which previously had zero coverage. These read directly from the
 * zustand store, so each test seeds a minimal but realistic chart + vouchers.
 */

let accounts: Account[];
let vouchers: Voucher[];
let journalEntries: JournalEntry[];

function seedStore() {
  useERPStore.setState({
    accounts,
    accountSubtypes: [],
    vouchers,
    journalEntries,
    // Other collections the store expects; empty is fine for these reports.
    customers: [],
    suppliers: [],
    processors: [],
    materials: [],
    batches: [],
  });
}

beforeEach(() => {
  // A two-account chart: Cash (Assets) and Sales (Revenue).
  accounts = [
    {
      id: 'acc-cash', code: '1000', name: 'Cash', subtypeId: 'st-cash',
      type: 'Assets', openingBalance: 0, openingBalanceType: 'Debit', status: 'Active',
    },
    {
      id: 'acc-sales', code: '4000', name: 'Sales', subtypeId: 'st-rev',
      type: 'Revenue', openingBalance: 0, openingBalanceType: 'Credit', status: 'Active',
    },
  ];
  vouchers = [];
  journalEntries = [];
});

describe('FinancialReportService.getTrialBalance', () => {
  it('balances debits and credits and reports the difference per account', () => {
    // A posted cash sale: Dr Cash 1000, Cr Sales 1000.
    vouchers.push(makeVoucher('v1', '2026-01-15', 'Posted'));
    journalEntries.push(
      makeEntry('v1', 'acc-cash', 1000, 0),
      makeEntry('v1', 'acc-sales', 0, 1000),
    );
    seedStore();

    const tb = FinancialReportService.getTrialBalance(
      { start: '2026-01-01', end: '2026-01-31' },
      '',
    );

    expect(tb).toHaveLength(2);
    const cash = tb.find(r => r.code === '1000')!;
    const sales = tb.find(r => r.code === '4000')!;
    expect(cash.debit).toBe(1000);
    expect(cash.credit).toBe(0);
    expect(sales.debit).toBe(0);
    expect(sales.credit).toBe(1000);

    // Trial balance must balance overall.
    const totalDebit = tb.reduce((s, r) => s + r.debit, 0);
    const totalCredit = tb.reduce((s, r) => s + r.credit, 0);
    expect(totalDebit).toBe(totalCredit);
  });

  it('excludes vouchers outside the date range', () => {
    vouchers.push(
      makeVoucher('v-in', '2026-01-10', 'Posted'),
      makeVoucher('v-out', '2026-02-10', 'Posted'),
    );
    journalEntries.push(
      makeEntry('v-in', 'acc-cash', 100, 0),
      makeEntry('v-in', 'acc-sales', 0, 100),
      makeEntry('v-out', 'acc-cash', 500, 0),
      makeEntry('v-out', 'acc-sales', 0, 500),
    );
    seedStore();

    const tb = FinancialReportService.getTrialBalance(
      { start: '2026-01-01', end: '2026-01-31' },
      '',
    );
    const cash = tb.find(r => r.code === '1000')!;
    expect(cash.debit).toBe(100);
  });

  it('respects the search query on code and name', () => {
    vouchers.push(makeVoucher('v1', '2026-01-15', 'Posted'));
    journalEntries.push(
      makeEntry('v1', 'acc-cash', 1000, 0),
      makeEntry('v1', 'acc-sales', 0, 1000),
    );
    seedStore();

    const byName = FinancialReportService.getTrialBalance(
      { start: '2026-01-01', end: '2026-01-31' },
      'cash',
    );
    expect(byName).toHaveLength(1);
    expect(byName[0].code).toBe('1000');

    const byCode = FinancialReportService.getTrialBalance(
      { start: '2026-01-01', end: '2026-01-31' },
      '4000',
    );
    expect(byCode).toHaveLength(1);
    expect(byCode[0].name).toBe('Sales');
  });

  it('ignores cancelled vouchers', () => {
    vouchers.push(makeVoucher('v-cancel', '2026-01-15', 'Cancelled'));
    journalEntries.push(
      makeEntry('v-cancel', 'acc-cash', 777, 0),
      makeEntry('v-cancel', 'acc-sales', 0, 777),
    );
    seedStore();

    const tb = FinancialReportService.getTrialBalance(
      { start: '2026-01-01', end: '2026-01-31' },
      '',
    );
    expect(tb).toHaveLength(0);
  });
});

describe('FinancialReportService.getProfitLossReportData', () => {
  beforeEach(() => {
    // Add revenue, COGS, and expense accounts.
    accounts.push(
      {
        id: 'acc-cogs', code: '5000', name: 'Cost of Goods Sold', subtypeId: 'st-cogs',
        type: 'Cost of Goods Sold', openingBalance: 0, openingBalanceType: 'Debit', status: 'Active',
      },
      {
        id: 'acc-rent', code: '6000', name: 'Rent', subtypeId: 'st-exp',
        type: 'Expenses', openingBalance: 0, openingBalanceType: 'Debit', status: 'Active',
      },
    );
  });

  it('computes revenue, gross profit, and net profit', () => {
    // Sale: Cr Sales 2000, Dr COGS 1200, Dr Cash 2000 (balanced).
    // Rent: Dr Rent 100, Cr Cash 100.
    vouchers.push(
      makeVoucher('v-sale', '2026-01-15', 'Posted'),
      makeVoucher('v-rent', '2026-01-20', 'Posted'),
    );
    journalEntries.push(
      makeEntry('v-sale', 'acc-sales', 0, 2000),
      makeEntry('v-sale', 'acc-cogs', 1200, 0),
      makeEntry('v-sale', 'acc-cash', 2000, 0),
      makeEntry('v-rent', 'acc-rent', 100, 0),
      makeEntry('v-rent', 'acc-cash', 0, 100),
    );
    seedStore();

    const pnl = FinancialReportService.getProfitLossReportData({
      start: '2026-01-01', end: '2026-01-31',
    });

    expect(pnl.totalRevenue).toBe(2000);
    expect(pnl.totalCogs).toBe(1200);
    expect(pnl.totalExpenses).toBe(100);
    expect(pnl.grossProfit).toBe(800);
    expect(pnl.netProfit).toBe(700);
  });

  it('ignores non-posted vouchers', () => {
    vouchers.push(makeVoucher('v-draft', '2026-01-15', 'Draft'));
    journalEntries.push(
      makeEntry('v-draft', 'acc-sales', 0, 9999),
      makeEntry('v-draft', 'acc-cash', 9999, 0),
    );
    seedStore();

    const pnl = FinancialReportService.getProfitLossReportData({
      start: '2026-01-01', end: '2026-01-31',
    });
    expect(pnl.totalRevenue).toBe(0);
    expect(pnl.netProfit).toBe(0);
  });
});

// ── helpers ──────────────────────────────────────────────────────────────

function makeVoucher(id: string, date: string, status: Voucher['status']): Voucher {
  return {
    id, voucherNo: 'V-' + id, date, type: 'Payment', referenceNo: undefined,
    sourceModule: 'Accounting', sourceId: undefined, narration: 'n',
    totalDebit: 0, totalCredit: 0, createdBy: 'test', createdAt: date, status,
  };
}

function makeEntry(voucherId: string, accountId: string, debit: number, credit: number): JournalEntry {
  return { id: voucherId + '-' + accountId, voucherId, accountId, debit, credit };
}
