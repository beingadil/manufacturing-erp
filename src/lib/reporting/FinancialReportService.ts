import { useERPStore } from '../../store/useERPStore';
import type { Account } from '../../types/erp';
import { AccountingEngine, compareLedgerEntries } from '../accounting/AccountingEngine';
import { InventoryCalculationService } from '../business/InventoryCalculationService';
import { ReportEngine } from './ReportEngine';

export class FinancialReportService {
  static getTrialBalance(dateRange: { start: string; end: string }, searchQuery: string) {
    const { journalEntries, vouchers, accounts } = useERPStore.getState();

    // Cancelled/deleted vouchers never affect the books (same rule the general
    // ledger applies). Skip their entries entirely so a voided voucher cannot
    // silently inflate a trial balance.
    const postedVoucherIds = new Set(
      vouchers.filter(v => v.status !== 'Cancelled' && v.status !== 'Deleted').map(v => v.id),
    );
    // Index vouchers by id once (O(n)) so the per-entry lookup is O(1) instead
    // of a linear scan — the report is over every journal entry, so this turns
    // an O(entries × vouchers) scan into O(entries).
    const voucherMap = new Map(vouchers.map(v => [v.id, v]));

    const mappedEntries = journalEntries
      .filter(entry => postedVoucherIds.has(entry.voucherId))
      .map(entry => {
        const voucher = voucherMap.get(entry.voucherId);
        // Classify by which side is non-zero. A line with neither side set
        // (or both) carries no amount, so it is dropped rather than forced
        // into one side — the old `debit > 0 ? Debit : Credit` labeled a zero
        // line as a Credit line, which is misleading in the report.
        if (entry.debit > 0) {
          return { ...entry, date: voucher?.date || '', type: 'Debit', amount: entry.debit };
        }
        if (entry.credit > 0) {
          return { ...entry, date: voucher?.date || '', type: 'Credit', amount: entry.credit };
        }
        return null;
      })
      .filter((e): e is NonNullable<typeof e> => e !== null);

    const filteredEntries = ReportEngine.filterByDateRange(mappedEntries, 'date', dateRange);

    // Accumulate per-account in a single pass (O(entries)) instead of
    // filtering the full entry list once per account (O(accounts × entries)).
    const debitByAccount = new Map<string, number>();
    const creditByAccount = new Map<string, number>();
    for (const e of filteredEntries) {
      if (e.type === 'Debit') debitByAccount.set(e.accountId, (debitByAccount.get(e.accountId) || 0) + e.amount);
      else creditByAccount.set(e.accountId, (creditByAccount.get(e.accountId) || 0) + e.amount);
    }

    const accountsData = accounts.map(a => {
      const debit = (a.openingBalanceType === 'Debit' ? a.openingBalance : 0) + (debitByAccount.get(a.id) || 0);
      const credit = (a.openingBalanceType === 'Credit' ? a.openingBalance : 0) + (creditByAccount.get(a.id) || 0);

      const finalDebit = debit > credit ? debit - credit : 0;
      const finalCredit = credit > debit ? credit - debit : 0;

      return {
        code: a.code,
        name: a.name,
        type: a.type,
        debit: finalDebit,
        credit: finalCredit
      };
    }).filter(a => a.debit > 0 || a.credit > 0)
      .sort((a,b) => a.code.localeCompare(b.code));

    return ReportEngine.search(accountsData, searchQuery, ['name', 'code']);
  }

  static getGeneralLedger(dateRange: { start: string; end: string }, searchQuery: string) {
    const { journalEntries, vouchers, accounts, customers, suppliers, processors } = useERPStore.getState();

    // Index the lookup tables once so the per-entry work is O(1) instead of a
    // linear scan. The general ledger is over every journal entry, so this
    // turns O(entries × tables) lookups into O(entries).
    const voucherMap = new Map(vouchers.map(v => [v.id, v]));
    const accountMap = new Map(accounts.map(a => [a.id, a]));
    const customerMap = new Map(customers.map(c => [c.id, c]));
    const supplierMap = new Map(suppliers.map(s => [s.id, s]));
    const processorMap = new Map(processors.map(p => [p.id, p]));
    // Fallback party lookup: parties carrying a legacy `accountId`. Built once.
    const customerByAccount = new Map(customers.map(c => [c.accountId, c]));
    const supplierByAccount = new Map(suppliers.map(s => [s.accountId, s]));
    const processorByAccount = new Map(processors.map(p => [p.accountId, p]));

    const mappedEntries = journalEntries.flatMap(entry => {
      const voucher = voucherMap.get(entry.voucherId);
      // Cancelled/deleted vouchers never affect a ledger (spec §14). Skip the
      // row entirely instead of printing an entry with an empty date.
      if (!voucher || voucher.status === 'Cancelled' || voucher.status === 'Deleted') return [];

      const account = accountMap.get(entry.accountId);

      // Party accounts are linked to their party through `linkedEntityId`;
      // the legacy `accountId` field on the party is only a fallback.
      let partyName = '-';
      if (account?.linkedEntityId) {
        const customer = customerMap.get(account.linkedEntityId);
        const supplier = supplierMap.get(account.linkedEntityId);
        const processor = processorMap.get(account.linkedEntityId);
        if (customer) partyName = customer.name;
        else if (supplier) partyName = supplier.name;
        else if (processor) partyName = processor.name;
      }
      if (partyName === '-') {
        if (account?.type === 'Assets') {
          const customer = customerByAccount.get(account.id);
          if (customer) partyName = customer.name;
        } else if (account?.type === 'Liabilities') {
          const supplier = supplierByAccount.get(account.id);
          const processor = processorByAccount.get(account.id);
          if (supplier) partyName = supplier.name;
          else if (processor) partyName = processor.name;
        }
      }

      return [{
        id: entry.id,
        voucherId: voucher.id,
        date: voucher.date,
        voucherNo: voucher.voucherNo,
        voucherType: voucher.type,
        createdAt: voucher.createdAt,
        accountCode: account?.code || '',
        accountName: account?.name || '',
        partyName,
        type: entry.debit > 0 ? 'Debit' : 'Credit',
        amount: entry.debit > 0 ? entry.debit : entry.credit,
        description: voucher.narration || '-'
      }];
    });

    const filteredEntries = ReportEngine.filterByDateRange(mappedEntries, 'date', dateRange);
    // Chronological order shared with every other ledger view.
    const ordered = [...filteredEntries].sort(compareLedgerEntries);
    return ReportEngine.search(ordered, searchQuery, ['accountName', 'voucherNo', 'partyName', 'description']);
  }


  static getAccountSummaryReportData(dateRange: any, search: any) {
    const state = useERPStore.getState();
    const { journalEntries, vouchers, accounts } = state;
    let filteredEntries = journalEntries.map(entry => {
  const voucher = vouchers.find(v => v.id === entry.voucherId);
  return {
      ...entry,
      date: voucher?.date || '',
      voucherNo: voucher?.voucherNo || '',
      type: entry.debit > 0 ? 'Debit' : 'Credit',
      amount: entry.debit > 0 ? entry.debit : entry.credit
  };
}).filter(e => {
  if (dateRange.start && dateRange.end) {
    const d = new Date(e.date);
    const start = new Date(dateRange.start);
    const end = new Date(dateRange.end);
    start.setHours(0,0,0,0); end.setHours(23,59,59,999);
    if (d < start || d > end) return false;
  }
  return true;
});

return accounts.map(a => {
  let debit = 0;
  let credit = 0;
  let netChange = 0;

  filteredEntries.filter(e => e.accountId === a.id).forEach(e => {
    if (e.type === 'Debit') { debit += e.amount; netChange += e.amount; }
    if (e.type === 'Credit') { credit += e.amount; netChange -= e.amount; }
  });

  return {
    id: a.id,
    code: a.code,
    name: a.name,
    type: a.type,
    debit,
    credit,
    netChange
  };
}).filter(a => a.debit > 0 || a.credit > 0)
  .filter(p => !search || p.name.toLowerCase().includes(search.toLowerCase()))
  .sort((a,b) => a.code.localeCompare(b.code));
  }


  static getBankBookReportData(dateRange: any, search: any) {
    const state = useERPStore.getState();
    const { journalEntries, vouchers, accounts } = state;
    // Assets that have "Bank" in name
const bankAccounts = accounts.filter(a => a.type === 'Assets' && a.name.toLowerCase().includes('bank'));
const bankIds = bankAccounts.map(a => a.id);

let filtered = journalEntries.map(entry => {
  const voucher = vouchers.find(v => v.id === entry.voucherId);
  return {
      ...entry,
      date: voucher?.date || '',
      voucherNo: voucher?.voucherNo || '',
      type: entry.debit > 0 ? 'Debit' : 'Credit',
      amount: entry.debit > 0 ? entry.debit : entry.credit
  };
}).filter(e => {
  if (!bankIds.includes(e.accountId)) return false;
  if (dateRange.start && dateRange.end) {
    const d = new Date(e.date);
    const start = new Date(dateRange.start);
    const end = new Date(dateRange.end);
    start.setHours(0,0,0,0); end.setHours(23,59,59,999);
    if (d < start || d > end) return false;
  }
  return true;
});

let runningBalance = 0; // Ideally we should calc opening balance before date range

return filtered.sort((a,b) => new Date(a.date).getTime() - new Date(b.date).getTime()).map(e => {
  const accountName = accounts.find(a => a.id === e.accountId)?.name || '';
  if (e.type === 'Debit') runningBalance += e.amount;
  if (e.type === 'Credit') runningBalance -= e.amount;
  return {
    ...e,
    accountName,
    runningBalance
  };
}).filter(p => !search || p.voucherNo.toLowerCase().includes(search.toLowerCase()) || p.accountName.toLowerCase().includes(search.toLowerCase()));
  }


  static getCashbookReportData(cashBankAccounts: any, dateRange: any, search: any) {
    const state = useERPStore.getState();
    const { accounts, journalEntries, vouchers } = state;
    const accountIds = new Set(cashBankAccounts.map((a: any) => a.id));
const entries = journalEntries.filter((je: any) => accountIds.has(je.accountId));

let runningBalance = cashBankAccounts.reduce((sum: number, a: any) => sum + (a.openingBalanceType === 'Debit' ? a.openingBalance : -a.openingBalance), 0);

const filtered = entries.filter(e => {
  const voucher = vouchers.find(v => v.id === e.voucherId);
  if (dateRange.start && dateRange.end) {
    const d = new Date(voucher?.date || '');
    const start = new Date(dateRange.start);
    const end = new Date(dateRange.end);
    start.setHours(0,0,0,0); end.setHours(23,59,59,999);
    return d >= start && d <= end;
  }
  return true;
}).map(je => {
  const voucher = vouchers.find(v => v.id === je.voucherId);
  const account = accounts.find(a => a.id === je.accountId);
  
  const type = je.debit > 0 ? 'Debit' : 'Credit';
  const amount = je.debit > 0 ? je.debit : je.credit;
  
  if (type === 'Debit') {
    runningBalance += amount;
  } else {
    runningBalance -= amount;
  }

  return {
    ...je,
    date: voucher?.date || new Date().toISOString(),
    referenceNo: voucher?.referenceNo || voucher?.voucherNo || '-',
    description: je.narration || voucher?.narration || '-',
    accountName: account?.name || 'Unknown',
    type,
    amount,
    currentBal: runningBalance
  };
}).filter(e => {
  if (!search) return true;
  const q = search.toLowerCase();
  return e.description.toLowerCase().includes(q) || 
         e.referenceNo.toLowerCase().includes(q) || 
         e.accountName.toLowerCase().includes(q);
}).sort((a, b) => new Date(b.date).getTime() - new Date(a.date).getTime());

return filtered;
  }


  static getExpenseAnalysisData(dateRange: any, search: any) {
    const state = useERPStore.getState();
    const { journalEntries, vouchers, accounts } = state;
    const expenseAccounts = accounts.filter(a => a.type === 'Expenses');

let filteredEntries = journalEntries.map(entry => {
  const voucher = vouchers.find(v => v.id === entry.voucherId);
  return {
      ...entry,
      date: voucher?.date || '',
      voucherNo: voucher?.voucherNo || '',
      type: entry.debit > 0 ? 'Debit' : 'Credit',
      amount: entry.debit > 0 ? entry.debit : entry.credit
  };
}).filter(e => {
  if (dateRange.start && dateRange.end) {
    const d = new Date(e.date);
    const start = new Date(dateRange.start);
    const end = new Date(dateRange.end);
    start.setHours(0,0,0,0); end.setHours(23,59,59,999);
    if (d < start || d > end) return false;
  }
  return true;
});

const expenses = expenseAccounts.map(account => {
  const entries = filteredEntries.filter(e => e.accountId === account.id);
  let balance = 0;
  
  // Expenses increase with Debit
  entries.forEach(e => {
    if (e.type === 'Debit') balance += e.amount;
    if (e.type === 'Credit') balance -= e.amount;
  });

  return {
    accountName: account.name,
    code: account.code,
    balance
  };
}).filter(e => e.balance > 0);

const totalExpense = expenses.reduce((sum, item) => sum + item.balance, 0);

const withPercentage = expenses.map(e => ({
    ...e,
    percentage: totalExpense > 0 ? (e.balance / totalExpense) * 100 : 0
}));

if (search) {
  return withPercentage.filter(e => e.accountName.toLowerCase().includes(search.toLowerCase()) || e.code.includes(search));
}
return withPercentage.sort((a,b) => b.balance - a.balance);
  }


  /**
   * Profit & Loss from the authoritative accounting engine — posted vouchers
   * only, within the period. Revenue − Cost of Goods Sold = Gross Profit;
   * Gross Profit − Operating Expenses = Net Profit. Purchases are inventory
   * (an asset), never an expense at purchase time — COGS is recognized on sale.
   */
  static getProfitLossReportData(dateRange: any) {
    const { journalEntries, vouchers, accounts } = useERPStore.getState();

    const activeVouchers = vouchers.filter(v =>
      v.status === 'Posted'
      && (!dateRange?.start || v.date >= dateRange.start)
      && (!dateRange?.end || v.date <= dateRange.end)
    );
    const activeIds = new Set(activeVouchers.map(v => v.id));
    const entries = journalEntries.filter(je => activeIds.has(je.voucherId));

    const netByAccount = new Map<string, number>();
    entries.forEach(je => {
      netByAccount.set(je.accountId, (netByAccount.get(je.accountId) || 0) + (je.debit || 0) - (je.credit || 0));
    });

    const section = (types: string[], isDebitNormal: boolean) => accounts
      .filter(a => types.includes(a.type))
      .map(a => {
        const net = netByAccount.get(a.id) || 0;
        return { id: a.id, code: a.code, type: a.type, name: a.name, balance: isDebitNormal ? net : -net };
      })
      .filter(r => Math.abs(r.balance) > 0.01);

    const revenueAccounts = section(['Revenue', 'Other Income'], false);
    const cogsAccounts = section(['Cost of Goods Sold'], true);
    const expenseAccounts = section(['Expenses', 'Other Expenses'], true);

    const totalRevenue = revenueAccounts.reduce((s, r) => s + r.balance, 0);
    const totalCogs = cogsAccounts.reduce((s, r) => s + r.balance, 0);
    const totalExpenses = expenseAccounts.reduce((s, r) => s + r.balance, 0);
    const grossProfit = totalRevenue - totalCogs;
    const netProfit = grossProfit - totalExpenses;

    return { revenueAccounts, totalRevenue, cogsAccounts, totalCogs, grossProfit, expenseAccounts, totalExpenses, netProfit };
  }

  /**
   * Balance Sheet as of a date, built from the authoritative accounting engine
   * (spec §19, §24). Accounts are grouped by subtype (Cash & Bank, Receivables,
   * Inventory, Fixed Assets, Payables, Loans, Taxes, ...) with clear subtotals,
   * and child/party accounts are rolled up into their parent control account so
   * the statement shows one AR/AP line per group instead of every customer and
   * supplier. Equity includes the current-period profit (revenue − expenses).
   */
  static getBalanceSheetData(asOfDate?: string) {
    const state = useERPStore.getState();
    const { accounts, accountSubtypes, journalEntries, vouchers, materials, batches } = state;
    const balances = AccountingEngine.getAccountBalances(accounts, journalEntries, vouchers, asOfDate || undefined);

    // Current-period profit from posted vouchers up to the as-of date.
    const activeEntries = journalEntries.filter(je => {
      const v = vouchers.find(x => x.id === je.voucherId);
      return v && v.status === 'Posted' && (!asOfDate || v.date <= asOfDate);
    });
    let revenue = 0;
    let expenses = 0;
    for (const je of activeEntries) {
      const acc = accounts.find(a => a.id === je.accountId);
      if (!acc) continue;
      if (acc.type === 'Revenue' || acc.type === 'Other Income') revenue += je.credit || 0;
      else if (acc.type === 'Cost of Goods Sold' || acc.type === 'Expenses' || acc.type === 'Other Expenses') expenses += je.debit || 0;
    }
    const netProfit = revenue - expenses;

    // Roll child (party) balances up into their parent control account.
    const childrenByParent = new Map<string, Account[]>();
    accounts.forEach(a => {
      if (a.parentId) childrenByParent.set(a.parentId, [...(childrenByParent.get(a.parentId) || []), a]);
    });
    const effBalance = new Map<string, number>();
    const computeEff = (a: Account): number => {
      const own = balances.get(a.id) || 0;
      const kids = childrenByParent.get(a.id) || [];
      const eff = own + kids.reduce((s, k) => s + computeEff(k), 0);
      effBalance.set(a.id, eff);
      return eff;
    };
    accounts.forEach(a => computeEff(a));

    const subtypeName = (a: Account) => accountSubtypes.find(s => s.id === a.subtypeId)?.name || '';

    const buildGroup = (
      label: string,
      type: Account['type'],
      subtypeNames: string[] | null,
      excludeSubtypes: string[] = []
    ) => {
      const inGroup = accounts.filter(a => {
        if (a.type !== type) return false;
        const sn = subtypeName(a);
        if (excludeSubtypes.includes(sn)) return false;
        if (subtypeNames) return subtypeNames.includes(sn);
        return true;
      });
      const rows = inGroup
        .filter(a => Math.abs(effBalance.get(a.id) || 0) > 0.01)
        // Hide children whose parent control account is already shown (rolled up)
        .filter(a => {
          if (!a.parentId) return true;
          return Math.abs(effBalance.get(a.parentId) || 0) <= 0.01;
        })
        .map(a => ({ id: a.id, code: a.code, name: a.name, balance: effBalance.get(a.id) || 0 }))
        .sort((a, b) => a.code.localeCompare(b.code));
      return { label, rows, total: rows.reduce((s, r) => s + r.balance, 0) };
    };

    const knownAssetSubtypes = ['Cash', 'Bank', 'Accounts Receivable', 'Inventory', 'Fixed Assets', 'Accumulated Depreciation'];
    const knownLiabilitySubtypes = ['Accounts Payable', 'Short-term Loans', 'Long-term Loans', 'Taxes Payable'];

    const assetGroups = [
      buildGroup('Cash & Bank', 'Assets', ['Cash', 'Bank']),
      buildGroup('Accounts Receivable', 'Assets', ['Accounts Receivable']),
      buildGroup('Inventory', 'Assets', ['Inventory']),
      buildGroup('Fixed Assets', 'Assets', ['Fixed Assets', 'Accumulated Depreciation']),
      buildGroup('Other Assets', 'Assets', null, knownAssetSubtypes),
    ];

    // ── Inventory: physical-stock split (Raw / Work-in-Progress / Finished) ──
    // The ledger holds the FULL purchase value in Raw Material Inventory (a
    // reclassification journal is NOT posted per dispatch/receipt, by design —
    // this keeps the logic engine and ledger untouched). To still show where
    // stock physically sits, the Inventory group is split into three derived
    // rows from the authoritative batch trail (Σ per-material stage values at
    // actual purchase cost). The group TOTAL is forced to equal the posted
    // ledger inventory balance, so the statement stays balanced and the ledger
    // remains the single source of truth for the accounting total.
    const inventoryGroup = assetGroups.find(g => g.label === 'Inventory');
    if (inventoryGroup) {
      const ledgerInvTotal = inventoryGroup.total;
      let rawVal = 0, wipVal = 0, finishedVal = 0;
      for (const m of materials) {
        const v = InventoryCalculationService.getMaterialStageValues(m.id, batches || []);
        rawVal += v.raw.value;
        wipVal += v.atProcessor.value;
        finishedVal += v.finished.value;
      }
      const derivedTotal = rawVal + wipVal + finishedVal;
      const variance = ledgerInvTotal - derivedTotal;
      // Map rows to the real inventory control accounts so drill-down still works.
      const invAccounts = accounts.filter(a => subtypeName(a) === 'Inventory');
      const rowFor = (kw: string, fallbackName: string, balance: number) => {
        const a = invAccounts.find(x => x.name.toLowerCase().includes(kw));
        return { id: a?.id || '', code: a?.code || '', name: a?.name || fallbackName, balance };
      };
      inventoryGroup.rows = [
        rowFor('raw material', 'Raw Material Inventory', rawVal),
        rowFor('work in progress', 'Work in Progress Inventory', wipVal),
        rowFor('finished goods', 'Finished Goods Inventory', finishedVal),
      ];
      // Absorb any ledger-vs-trail variance (e.g. legacy/no-batch stock) into a
      // reconciling line so the group total always equals the ledger total.
      if (Math.abs(variance) > 0.01) {
        inventoryGroup.rows.push({ id: '', code: '', name: 'Inventory Variance', balance: variance });
      }
      inventoryGroup.rows = inventoryGroup.rows.filter(r => Math.abs(r.balance) > 0.01);
      inventoryGroup.total = ledgerInvTotal;
    }

    const liabilityGroups = [
      buildGroup('Accounts Payable', 'Liabilities', ['Accounts Payable']),
      buildGroup('Loans & Borrowings', 'Liabilities', ['Short-term Loans', 'Long-term Loans']),
      buildGroup('Taxes Payable', 'Liabilities', ['Taxes Payable']),
      buildGroup('Other Liabilities', 'Liabilities', null, knownLiabilitySubtypes),
    ];

    const equityAccounts = accounts
      .filter(a => a.type === 'Equity' && Math.abs(effBalance.get(a.id) || 0) > 0.01)
      .filter(a => {
        if (!a.parentId) return true;
        return Math.abs(effBalance.get(a.parentId) || 0) <= 0.01;
      })
      .map(a => ({ id: a.id, code: a.code, name: a.name, balance: effBalance.get(a.id) || 0 }))
      .sort((a, b) => a.code.localeCompare(b.code));

    const totalAssets = assetGroups.reduce((s, g) => s + g.total, 0);
    const totalLiabilities = liabilityGroups.reduce((s, g) => s + g.total, 0);
    const totalEquityAccounts = equityAccounts.reduce((s, r) => s + r.balance, 0);
    const totalEquity = totalEquityAccounts + netProfit;

    return {
      assetGroups,
      totalAssets,
      liabilityGroups,
      totalLiabilities,
      equityAccounts,
      totalEquityAccounts,
      netProfit,
      totalEquity,
      balanced: Math.abs(totalAssets - (totalLiabilities + totalEquity)) < 0.01,
    };
  }


  static getReceivableAgingReportData(dateRange: any, search: any) {
    const state = useERPStore.getState();
    const { journalEntries, vouchers, accounts, customers } = state;
    // In a real app we'd look at invoice dates. Here we'll just mock aging based on customer balances
const customerAccounts = accounts.filter(a => a.type === 'Assets' && customers.some(c => c.name === a.name));

let filteredEntries = journalEntries.map(entry => {
  const voucher = vouchers.find(v => v.id === entry.voucherId);
  return {
      ...entry,
      date: voucher?.date || '',
      voucherNo: voucher?.voucherNo || '',
      type: entry.debit > 0 ? 'Debit' : 'Credit',
      amount: entry.debit > 0 ? entry.debit : entry.credit
  };
}).filter(e => {
  if (dateRange.start && dateRange.end) {
    const d = new Date(e.date);
    const start = new Date(dateRange.start);
    const end = new Date(dateRange.end);
    start.setHours(0,0,0,0); end.setHours(23,59,59,999);
    if (d < start || d > end) return false;
  }
  return true;
});

const balances = customers.map(customer => {
  const account = customerAccounts.find(a => a.name === customer.name);
  if (!account) return { customerName: customer.name, balance: 0 };
  
  const entries = filteredEntries.filter(e => e.accountId === account.id);
  let balance = account.openingBalanceType === 'Debit' ? account.openingBalance : -account.openingBalance;
  
  entries.forEach(e => {
    if (e.type === 'Debit') balance += e.amount;
    if (e.type === 'Credit') balance -= e.amount;
  });

  return {
    customerName: customer.name,
    balance,
    // Mock aging
    age30: balance * 0.4 || 0,
    age60: balance * 0.3 || 0,
    age90: balance * 0.2 || 0,
    ageOlder: balance * 0.1 || 0
  };
}).filter(c => c.balance > 0);

if (search) {
  return balances.filter(c => c.customerName.toLowerCase().includes(search.toLowerCase()));
}
return balances.sort((a,b) => b.balance - a.balance);
  }


  static getPayableAgingReportData(dateRange: any, search: any) {
    const state = useERPStore.getState();
    const { journalEntries, vouchers, accounts, suppliers } = state;
    // Supplier accounts are Liability-type accounts matching a supplier name.
    const supplierAccounts = accounts.filter(a => a.type === 'Liabilities' && suppliers.some(s => s.name === a.name));

    let filteredEntries = journalEntries.map(entry => {
      const voucher = vouchers.find(v => v.id === entry.voucherId);
      return {
        ...entry,
        date: voucher?.date || '',
        voucherNo: voucher?.voucherNo || '',
        type: entry.debit > 0 ? 'Debit' : 'Credit',
        amount: entry.debit > 0 ? entry.debit : entry.credit
      };
    }).filter(e => {
      if (dateRange.start && dateRange.end) {
        const d = new Date(e.date);
        const start = new Date(dateRange.start);
        const end = new Date(dateRange.end);
        start.setHours(0,0,0,0); end.setHours(23,59,59,999);
        if (d < start || d > end) return false;
      }
      return true;
    });

    const balances = suppliers.map(supplier => {
      const account = supplierAccounts.find(a => a.name === supplier.name);
      if (!account) return { supplierName: supplier.name, balance: 0 };

      const entries = filteredEntries.filter(e => e.accountId === account.id);
      let balance = account.openingBalanceType === 'Credit' ? account.openingBalance : -account.openingBalance;

      entries.forEach(e => {
        if (e.type === 'Credit') balance += e.amount;
        if (e.type === 'Debit') balance -= e.amount;
      });

      return {
        supplierName: supplier.name,
        balance,
        // Mock aging on the payable balance
        age30: balance * 0.4 || 0,
        age60: balance * 0.3 || 0,
        age90: balance * 0.2 || 0,
        ageOlder: balance * 0.1 || 0
      };
    }).filter(c => c.balance > 0);

    if (search) {
      return balances.filter(c => c.supplierName.toLowerCase().includes(search.toLowerCase()));
    }
    return balances.sort((a,b) => b.balance - a.balance);
  }


  static getRevenueAnalysisData(dateRange: any, search: any) {
    const state = useERPStore.getState();
    const { journalEntries, vouchers, accounts } = state;
    const revenueAccounts = accounts.filter(a => a.type === 'Revenue');

let filteredEntries = journalEntries.map(entry => {
  const voucher = vouchers.find(v => v.id === entry.voucherId);
  return {
      ...entry,
      date: voucher?.date || '',
      voucherNo: voucher?.voucherNo || '',
      type: entry.debit > 0 ? 'Debit' : 'Credit',
      amount: entry.debit > 0 ? entry.debit : entry.credit
  };
}).filter(e => {
  if (dateRange.start && dateRange.end) {
    const d = new Date(e.date);
    const start = new Date(dateRange.start);
    const end = new Date(dateRange.end);
    start.setHours(0,0,0,0); end.setHours(23,59,59,999);
    if (d < start || d > end) return false;
  }
  return true;
});

const revenues = revenueAccounts.map(account => {
  const entries = filteredEntries.filter(e => e.accountId === account.id);
  let balance = 0;
  
  // Revenue increases with Credit
  entries.forEach(e => {
    if (e.type === 'Credit') balance += e.amount;
    if (e.type === 'Debit') balance -= e.amount;
  });

  return {
    accountName: account.name,
    code: account.code,
    balance
  };
}).filter(e => e.balance > 0);

const totalRevenue = revenues.reduce((sum, item) => sum + item.balance, 0);

const withPercentage = revenues.map(e => ({
    ...e,
    percentage: totalRevenue > 0 ? (e.balance / totalRevenue) * 100 : 0
}));

if (search) {
  return withPercentage.filter(e => e.accountName.toLowerCase().includes(search.toLowerCase()) || e.code.includes(search));
}
return withPercentage.sort((a,b) => b.balance - a.balance);
  }

}