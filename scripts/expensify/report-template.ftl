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
<#if addHeader>
reportID,reportName,accountEmail,managerEmail,status,submitted,approved,reimbursed,transactionID,created,merchant,amount,currency,category,categoryGlCode,tag,comment,reimbursable,billable,isDistance,units.count,units.rate,receiptID,receiptFilename,receiptObject.url,policyID,displayStatus,reportTotal,originalAmount,originalCurrency,currencyConversionRate,inserted,recordType
</#if>
<#list reports as report>
  <#assign header = [id(report.reportID), report.reportName, report.accountEmail, report.managerEmail!'',
    report.status, report.submitted!'', report.approved!'', report.reimbursed!'']>
  <#assign totals = [report.policyID, report.displayStatus!'', money(report.total)]>
  <#if !report.transactionList?has_content>
    <#assign row = header + ['', '', '', '', report.currency, '', '', '', '', '', '', '', '', '', '', '', ''] + totals + ['', '', '', '', 'report']>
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
    <#assign row = header + [
      id(expense.transactionID), created, merchant, reportAmount,
      report.currency, expense.category!'', expense.categoryGlCode!'', expense.tag!'', expense.comment!'',
      (expense.reimbursable?string('true', 'false'))!'', (expense.billable?string('true', 'false'))!'',
      (expense.isDistance?string('true', 'false'))!'', (expense.units.count)!'', (expense.units.rate)!'',
      id(expense.receiptID!''), expense.receiptFilename!'', (expense.receiptObject.url)!''
    ] + totals + [money(expense.amount), expense.currency,
      (expense.currencyConversionRate?c)!'', expense.inserted!'', 'expense'
    ]>
<#list row as value>${csv(value)}<#sep>,</#sep></#list>
  </#list>
</#list>
