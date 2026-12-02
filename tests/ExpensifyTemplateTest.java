import freemarker.template.Configuration;
import java.io.File;
import java.io.StringWriter;
import java.util.Arrays;
import java.util.List;
import java.util.Map;

/** Run with a JDK and FreeMarker 2.3.32 on the classpath, from the checkout root. */
class ExpensifyTemplateTest {
    public static void main(String[] args) throws Exception {
        var configuration = new Configuration(Configuration.VERSION_2_3_32);
        configuration.setDirectoryForTemplateLoading(new File("scripts/expensify"));
        var expenses = List.of(
            Map.of("merchant", "Rail", "created", "2026-10-01", "amount", 1329, "convertedAmount", 1835,
                "transactionID", "18446744073005000001", "currency", "CAD", "reimbursable", true, "billable", false, "isDistance", false),
            Map.of("merchant", "Unpriced", "created", "2026-10-02", "amount", 500, "currency", "EUR", "transactionID", "2", "taxAmount", 75));
        var reports = List.of(report("R1", expenses, 1835), report("R2", List.of(), 0));
        var writer = new StringWriter();
        configuration.getTemplate("report-template.ftl").process(Map.of("reports", reports, "addHeader", true), writer);
        var lines = writer.toString().lines().toList();
        if (lines.size() != 4) throw new AssertionError("Expected both expenses and the empty report");
        var headers = Arrays.asList(lines.get(0).split(","));
        // These fixtures contain no embedded delimiters. The production CSV parser tests cover quoted text.
        check(headers, lines.get(1), Map.of("transactionID", "18446744073005000001", "amount", "18.35",
            "currency", "USD", "originalAmount", "13.29", "originalCurrency", "CAD", "reimbursable", "true"));
        check(headers, lines.get(2), Map.of("amount", "", "originalAmount", "5.00", "reimbursable", "", "billable", "", "isDistance", ""));
        check(headers, lines.get(3), Map.of("reportID", "R2", "reportTotal", "0.00", "transactionID", "", "recordType", "report"));
        check(headers, lines.get(3), Map.of("unmappedReportFields", "approvers"));
        check(headers, lines.get(2), Map.of("unmappedExpenseFields", "taxAmount"));
    }

    static Map<String, Object> report(String id, List<?> expenses, int total) {
        return Map.of("reportID", id, "reportName", "Travel", "accountEmail", "worker@example.com", "status", "Open",
            "currency", "USD", "policyID", "P1", "total", total, "transactionList", expenses, "approvers", List.of(Map.of("email", "reviewer@example.com")));
    }

    static void check(List<String> headers, String line, Map<String, String> expected) {
        var fields = line.split(",", -1);
        if (headers.size() != fields.length) throw new AssertionError("Incorrect field count");
        expected.forEach((key, value) -> {
            if (!fields[headers.indexOf(key)].equals("\"" + value + "\"")) throw new AssertionError("Incorrect " + key);
        });
    }
}
