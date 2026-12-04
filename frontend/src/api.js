const BASE = '/api.php';

async function call(action, { method = 'GET', params = {}, body } = {}) {
  let url = `${BASE}?action=${encodeURIComponent(action)}`;
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== null && v !== '') {
      url += `&${encodeURIComponent(k)}=${encodeURIComponent(v)}`;
    }
  }

  const opts = { method, credentials: 'include' };
  if (method === 'POST') {
    opts.headers = { 'Content-Type': 'application/json' };
    opts.body = JSON.stringify({ action, ...(body || {}) });
  }

  const res = await fetch(url, opts);
  let data;
  try {
    data = await res.json();
  } catch {
    throw new Error(`Server returned an unreadable response (status ${res.status}).`);
  }
  if (!data.ok) {
    if (res.status === 401 && action !== 'login' && action !== 'me' && action !== 'logout') {
      window.dispatchEvent(new Event('rv:session-expired'));
    }
    const err = new Error(data.error || 'Something went wrong.');
    if (data.code) err.code = data.code;
    throw err;
  }
  return data;
}

export const api = {
  // auth
  login: (username, password) => call('login', { method: 'POST', body: { username, password } }),
  logout: () => call('logout', { method: 'POST' }),
  me: () => call('me'),

  // dashboard / summary
  getDashboard: () => call('get_dashboard'),
  getCompanyDashboard: (params) => call('get_company_dashboard', { params }),
  getExecDashboard: () => call('get_exec_dashboard'),
  getSummary: (params) => call('get_summary', { params }),

  // companies
  getCompanies: () => call('get_companies'),
  getCompany: (id) => call('get_company', { params: { id } }),
  createCompany: (body) => call('create_company', { method: 'POST', body }),
  updateCompany: (body) => call('update_company', { method: 'POST', body }),
  deleteCompany: (id) => call('delete_company', { method: 'POST', body: { id } }),
  updateCompanyStatus: (id, status) => call('update_company_status', { method: 'POST', body: { id, status } }),
  getBranches: () => call('get_branches'),

  // HMO providers
  getHmos: () => call('get_hmos'),
  getHmo: (id) => call('get_hmo', { params: { id } }),
  getHmoPartners: () => call('get_hmo_partners'),
  addHmoPartner: (hmoId, companyId) => call('add_hmo_partner', { method: 'POST', body: { hmo_id: hmoId, company_id: companyId } }),
  removeHmoPartner: (hmoId, companyId) => call('remove_hmo_partner', { method: 'POST', body: { hmo_id: hmoId, company_id: companyId } }),

  // billing
  getBilling: () => call('get_billing'),
  saveBilling: (body) => call('save_billing', { method: 'POST', body }),
  parseSoa: (file_name, data) => call('parse_soa', { method: 'POST', body: { file_name, data } }),
  postBilling: (id) => call('post_billing', { method: 'POST', body: { id } }),
  voidBilling: (id) => call('void_billing', { method: 'POST', body: { id } }),

  // ledger
  getLedger: (companyId) => call('get_ledger', { params: { company_id: companyId } }),
  quickAddLedger: (companyId) => call('quick_add_ledger', { method: 'POST', body: { company_id: companyId } }),
  setTaxOff: (ids, off) => call('set_tax_off', { method: 'POST', body: { ids, off: off ? 1 : 0 } }),
  inlineUpdateLedger: (id, field, value, allowShared) => call('inline_update_ledger', { method: 'POST', body: { id, field, value, allow_shared: allowShared ? 1 : 0 } }),
  getPayments: (ledgerEntryId) => call('get_payments', { params: { ledger_entry_id: ledgerEntryId } }),
  addPayment: (ledgerEntryId, body) => call('add_payment', { method: 'POST', body: { ...body, ledger_entry_id: ledgerEntryId } }),
  setPaymentTax: (ledgerEntryId, tax) => call('set_payment_tax', { method: 'POST', body: { ledger_entry_id: ledgerEntryId, tax } }),
  updatePayment: (id, body) => call('update_payment', { method: 'POST', body: { ...body, id } }),
  deletePayment: (id) => call('delete_payment', { method: 'POST', body: { id } }),
  addPaymentProof: (paymentId, fileName, data) => call('add_payment_proof', { method: 'POST', body: { payment_id: paymentId, file_name: fileName, data } }),
  addLedgerProof: (entryId, fileName, data) => call('add_payment_proof', { method: 'POST', body: { ledger_entry_id: entryId, file_name: fileName, data } }),
  deletePaymentProof: (id) => call('delete_payment_proof', { method: 'POST', body: { id } }),
  paymentProofUrl: (id) => `${BASE}?action=get_payment_proof&id=${encodeURIComponent(id)}`,
  chargeEntryToCompany: (id) => call('charge_entry_to_company', { method: 'POST', body: { id } }),
  returnEntryToHmo: (id) => call('return_entry_to_hmo', { method: 'POST', body: { id } }),
  deleteLedger: (id) => call('delete_ledger', { method: 'POST', body: { id } }),
  getSettings: () => call('get_settings'),
  getBackupInfo: (withTables = false) => call('get_backup_info', withTables ? { params: { tables: 1 } } : {}),
  getAudit: (params) => call('get_audit', { params }),
  getDeleted: () => call('get_deleted'),
  restoreDeleted: (id) => call('restore_deleted', { method: 'POST', body: { id } }),
  changeUserRole: (id, role) => call('change_user_role', { method: 'POST', body: { id, role } }),
  saveBankName: (name) => call('save_bank_name', { method: 'POST', body: { name } }),
  getMaintenance: () => call('get_maintenance'),
  saveMaintenance: (m) => call('save_maintenance', { method: 'POST', body: m }),
  saveTheme: (sidebar, accent) => call('save_theme', { method: 'POST', body: { sidebar, accent } }),
  saveBrand: (name, mark) => call('save_brand', { method: 'POST', body: { name, mark } }),
  getNavAccess: () => call('get_nav_access'),
  saveNavAccess: (access) => call('save_nav_access', { method: 'POST', body: { access } }),
  getBranchSites: () => call('get_branch_sites'),
  saveBranchSites: (sites) => call('save_branch_sites', { method: 'POST', body: { sites } }),
  saveCoveredPeriodSetting: (enabled) => call('save_covered_period_setting', { method: 'POST', body: { auto_covered_period: enabled } }),
  saveCoveredPeriodRules: (rules) => call('save_covered_period_rules', { method: 'POST', body: { rules } }),
  saveReportLineLevel: (level) => call('save_report_line_level', { method: 'POST', body: { report_line_level: level } }),
  saveReportFollowBillingDate: (enabled) => call('save_report_follow_billing_date', { method: 'POST', body: { report_follow_billing_date: enabled } }),
  savePaymentTerms: (months) => call('save_payment_terms', { method: 'POST', body: { months } }),
  saveAgingSetting: (enabled, days) => call('save_aging_setting', { method: 'POST', body: { aging_grace_enabled: enabled, aging_grace_days: days } }),
  saveTaxSetting: (percent, companyId, recalc) =>
    call('save_tax_setting', { method: 'POST', body: { tax_withheld_percent: percent, company_id: companyId, recalc_existing: recalc ? 1 : 0 } }),

  // reports
  getAging: (params) => call('get_aging', { params }),
  getPastDue: () => call('get_past_due'),
  getPdcTracker: (year) => call('get_pdc_tracker', { params: { year } }),
  savePdcAmount: (year, month, amount, item_id, pay_date) => call('save_pdc_amount', { method: 'POST', body: { year, month, amount, item_id, pay_date } }),
  savePdcItem: (item_id, d) => call('save_pdc_item', { method: 'POST', body: { item_id, ...d } }),
  managePdcItem: (d) => call('manage_pdc_item', { method: 'POST', body: d }),
  setPdcPaid: (item_id, year, month, paid) => call('set_pdc_paid', { method: 'POST', body: { item_id, year, month, paid } }),
  savePdcBulk: (item_id, entries) => call('save_pdc_bulk', { method: 'POST', body: { item_id, entries } }),
  getCombinedNames: () => call('get_combined_names'),
  saveCombinedExcluded: (scopes) => call('save_combined_excluded', { method: 'POST', body: { scopes } }),
  getCombinedHmo: (name, from, to) => call('get_combined_hmo', { params: { name, from: from || '', to: to || '' } }),
  getMonthlyReport: (params) => call('get_monthly_report', { params }),
  getDiscounts: (params) => call('get_discounts', { params }),
  getDeductions: (params) => call('get_deductions', { params }),

  // soa tracker
  getSoaTracker: (prefix) => call('get_soa_tracker', { params: { prefix } }),
  soaGenerate: (body) => call('soa_generate', { method: 'POST', body }),
  soaUpdateEntry: (body) => call('soa_update_entry', { method: 'POST', body }),
  soaDelete: (id, clearLedger) => call('soa_delete', { method: 'POST', body: { id, clear_ledger: clearLedger ? 1 : 0 } }),
  soaCheck: (number) => call('soa_check', { params: { number } }),

  // users (admin only)
  getUsers: () => call('get_users'),
  saveUserModules: (id, receivables, payables) => call('save_user_modules', { method: 'POST', body: { id, receivables, payables } }),
  createUser: (body) => call('create_user', { method: 'POST', body }),
  updateUser: (body) => call('update_user', { method: 'POST', body }),
  deleteUser: (id) => call('delete_user', { method: 'POST', body: { id } }),

  // monitoring
  // payables (admin)
  getPayables: () => call('get_payables'),
  getCashPosition: () => call('get_cash_position'),
  saveCashPosition: (future) => call('save_cash_position', { method: 'POST', body: { future } }),
  getMainFund: () => call('get_main_fund'),
  getMainDay: (date) => call('get_main_day', { params: { date } }),
  saveMainFund: (data) => call('save_main_fund', { method: 'POST', body: { data } }),
  savePayable: (body) => call('save_payable', { method: 'POST', body }),
  saveAccountTitles: (titles, names) => call('save_account_titles', { method: 'POST', body: { titles, names } }),
  addPayablesBulk: (items, released = false) => call('add_payables_bulk', { method: 'POST', body: { items, released } }),
  setPayableStatus: (id, status) => call('set_payable_status', { method: 'POST', body: { id, status } }),
  setPayableRelease: (id, release_status) => call('set_payable_release', { method: 'POST', body: { id, release_status } }),
  clearReleasedPayable: (id) => call('clear_released_payable', { method: 'POST', body: { id } }),
  deletePayable: (id) => call('delete_payable', { method: 'POST', body: { id } }),
  clearPayables: (ids) => call('clear_payables', { method: 'POST', body: { ids } }),

  getMonitoring: () => call('get_monitoring'),
  createMonitoring: (body) => call('create_monitoring', { method: 'POST', body }),
  updateMonitoring: (body) => call('update_monitoring', { method: 'POST', body }),
  deleteMonitoring: (id) => call('delete_monitoring', { method: 'POST', body: { id } }),
};