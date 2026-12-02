<#-- Expensify Integration Server combinedReportData, one row per expense. -->
<#setting locale="en_US">
<#function csv value>
  <#return '"' + value?string?replace('"', '""') + '"'>
</#function>
<#function id value>
  <#if value?is_number><#return value?string["0"]></#if>
  <#return value>
</#function>
<#function money value>
  <#return (value / 100)?string["0.00"]>
</#function>
<#-- Export field names for the reconciliation receipt, without copying unsupported values. -->
<#function omitted data mapped prefix="">
  <#local names = []>
  <#list data?keys?sort as key>
    <#if !mapped?seq_contains(key) && data[key]?has_content>
      <#local names = names + [prefix + key?matches("[A-Za-z0-9_.-]{1,100}")?then(key, "custom field")]>
    </#if>
  </#list>
  <#return names>
</#function>
<#assign mappedReport = ["reportID", "reportName", "accountEmail", "managerEmail", "status", "submitted",
  "approved", "reimbursed", "currency", "policyID", "displayStatus", "total", "transactionList"]>
<#assign mappedExpense = ["transactionID", "created", "modifiedCreated", "merchant", "modifiedMerchant", "amount",
  "modifiedAmount", "convertedAmount", "currency", "category", "categoryGlCode", "tag", "comment", "reimbursable",
  "billable", "isDistance", "units", "receiptID", "receiptFilename", "receiptObject", "currencyConversionRate", "inserted"]>
<#if addHeader>
reportID,reportName,accountEmail,managerEmail,status,submitted,approved,reimbursed,transactionID,created,merchant,amount,currency,category,categoryGlCode,tag,comment,reimbursable,billable,isDistance,units.count,units.rate,receiptID,receiptFilename,receiptObject.url,policyID,displayStatus,reportTotal,originalAmount,originalCurrency,currencyConversionRate,inserted,recordType,unmappedReportFields,unmappedExpenseFields
</#if>
<#list reports as report>
  <#assign header = [id(report.reportID), report.reportName, report.accountEmail, report.managerEmail!'',
    report.status, report.submitted!'', report.approved!'', report.reimbursed!'']>
  <#assign reportNotes = omitted(report, mappedReport)?join("|")>
  <#assign totals = [report.policyID, report.displayStatus!'', money(report.total)]>
  <#if !report.transactionList?has_content>
    <#assign row = header + ['', '', '', '', report.currency, '', '', '', '', '', '', '', '', '', '', '', ''] + totals + ['', '', '', '', 'report', reportNotes, '']>
<#list row as value>${csv(value)}<#sep>,</#sep></#list>
  </#if>
  <#list report.transactionList as expense>
    <#assign merchant = expense.merchant, created = expense.created, amount = expense.amount>
    <#if expense.modifiedMerchant?has_content><#assign merchant = expense.modifiedMerchant></#if>
    <#if expense.modifiedCreated?has_content><#assign created = expense.modifiedCreated></#if>
    <#if expense.modifiedAmount?has_content><#assign amount = expense.modifiedAmount></#if>
    <#if expense.convertedAmount?has_content><#assign amount = expense.convertedAmount></#if>
    <#assign reportAmount = ''>
    <#if expense.currency == report.currency || expense.convertedAmount?has_content><#assign reportAmount = money(amount)></#if>
    <#assign notes = omitted(expense, mappedExpense) + omitted(expense.units!{}, ["count", "rate"], "units.") +
      omitted(expense.receiptObject!{}, ["url"], "receiptObject.")>
    <#if expense.modifiedMerchant?has_content && expense.merchant != merchant><#assign notes = notes + ["original merchant"]></#if>
    <#if expense.modifiedCreated?has_content && expense.created != created><#assign notes = notes + ["original expense date"]></#if>
    <#if expense.modifiedAmount?has_content && expense.convertedAmount?has_content><#assign notes = notes + ["modifiedAmount"]></#if>
    <#assign row = header + [
      id(expense.transactionID), created, merchant, reportAmount,
      report.currency, expense.category!'', expense.categoryGlCode!'', expense.tag!'', expense.comment!'',
      (expense.reimbursable?string('true', 'false'))!'', (expense.billable?string('true', 'false'))!'',
      (expense.isDistance?string('true', 'false'))!'', (expense.units.count)!'', (expense.units.rate)!'',
      id(expense.receiptID!''), expense.receiptFilename!'', (expense.receiptObject.url)!''
    ] + totals + [money(expense.amount), expense.currency,
      (expense.currencyConversionRate?c)!'', expense.inserted!'', 'expense', reportNotes, notes?join('|')
    ]>
<#list row as value>${csv(value)}<#sep>,</#sep></#list>
  </#list>
</#list>
