import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createJavaEvalRepository, familySchema, type EvalFamily } from "../src/fixtures/java-eval"
import { hashJson } from "../src/canonical-json"

type Scenario = { id: string; suite: "dev" | "acceptance"; category: string; sources: Record<string, string>; change: { file: string; before: string; defect: string; normal: string }; assertion: string; rule: string; trigger: string; cause: string; consequence: string }
const java = (text: string) => `package example;\n\n${text.trim()}\n`
const scenarios: Scenario[] = [
  { id: "dev-null", suite: "dev", category: "cross-file-null", sources: {
    OrderService: java(`import java.util.List;
import java.util.Map;
public final class OrderService {
  private final Map<String, List<String>> orders = Map.of("active", List.of("A1", "A2"));
  public List<String> findOrders(String customer) {
    if (!orders.containsKey(customer)) return List.of();
    return orders.get(customer);
  }
}`),
    OrderSummary: java(`public final class OrderSummary {
  public int itemCount(String customer) {
    int count = 0;
    for (String item : new OrderService().findOrders(customer)) count++;
    return count;
  }
}`),
  }, change: { file: "OrderService", before: "return List.of();", defect: "return null;", normal: "return java.util.Collections.emptyList();" },
    assertion: `OrderSummary summary = new OrderSummary();\n    if (summary.itemCount("missing") != 0 || summary.itemCount("active") != 2) throw new AssertionError("missing orders count as zero");`,
    rule: "Customers without orders have an item count of zero.", trigger: "itemCount(\"missing\")", cause: "OrderService returns null and OrderSummary iterates that result without a null guard.", consequence: "The summary throws NullPointerException instead of returning zero." },
  { id: "dev-branch", suite: "dev", category: "condition-branch", sources: {
    EligibilityChecker: java(`public final class EligibilityChecker {
  public boolean eligible(boolean active, int totalCents) {
    return active && totalCents >= 10_000;
  }
}`),
  }, change: { file: "EligibilityChecker", before: "return active && totalCents >= 10_000;", defect: "return active || totalCents >= 10_000;", normal: "if (!active) return false;\n    return totalCents >= 10_000;" },
    assertion: `EligibilityChecker gate = new EligibilityChecker();\n    if (gate.eligible(false, 20_000) || gate.eligible(true, 9_999) || !gate.eligible(true, 10_000)) throw new AssertionError("both activity and threshold are required");`,
    rule: "A discount requires an active account and at least 10000 cents of orders.", trigger: "An inactive account has 20000 cents of orders.", cause: "The eligibility conjunction becomes a disjunction.", consequence: "Ineligible accounts receive discounts." },
  { id: "dev-compat", suite: "dev", category: "return-field-compat", sources: {
    InvoiceSerializer: java(`import java.util.Map;
public final class InvoiceSerializer {
  public Map<String, Long> serialize(long cents) {
    return Map.of("totalCents", cents);
  }
}`),
    BillingExporter: java(`public final class BillingExporter {
  public long exportCents(long cents) {
    return new InvoiceSerializer().serialize(cents).get("totalCents").longValue();
  }
}`),
  }, change: { file: "InvoiceSerializer", before: 'return Map.of("totalCents", cents);', defect: 'return Map.of("amountCents", cents);', normal: 'return Map.of("totalCents", cents, "issuedAtEpochSec", 0L);' },
    assertion: `if (new BillingExporter().exportCents(1234L) != 1234L) throw new AssertionError("exported total preserves the wire field");`,
    rule: "The billing exporter consumes the totalCents field.", trigger: "BillingExporter exports any invoice.", cause: "The serializer renames totalCents while its consumer still reads totalCents.", consequence: "Invoice export throws instead of returning the total." },
  { id: "dev-computed", suite: "dev", category: "computed-result", sources: {
    ProrationCalculator: java(`public final class ProrationCalculator {
  public long charge(int monthlyCents, int usedDays, int totalDays) {
    return monthlyCents * usedDays / totalDays;
  }
}`),
  }, change: { file: "ProrationCalculator", before: "return monthlyCents * usedDays / totalDays;", defect: "return (usedDays / totalDays) * monthlyCents;", normal: "return (long) monthlyCents * usedDays / totalDays;" },
    assertion: `ProrationCalculator calc = new ProrationCalculator();\n    if (calc.charge(3000, 10, 30) != 1000 || calc.charge(3000, 30, 30) != 3000) throw new AssertionError("partial months retain their charge");`,
    rule: "Prorated cents equal monthly cents times used days divided by total days.", trigger: "A customer uses 10 days of a 30-day month costing 3000 cents.", cause: "Integer division of usedDays by totalDays truncates before multiplication.", consequence: "The customer is charged zero rather than 1000 cents." },
  { id: "acc-null", suite: "acceptance", category: "cross-file-null", sources: {
    Manifest: java(`public record Manifest(String code, int weightGrams) {
  public static final Manifest EMPTY = new Manifest("UNKNOWN", 0);
}`),
    CarrierLookup: java(`import java.util.Map;
public final class CarrierLookup {
  private final Map<String, Manifest> manifests = Map.of("BX", new Manifest("BX", 250));
  public Manifest findManifest(String code) {
    return manifests.getOrDefault(code, Manifest.EMPTY);
  }
}`),
    DispatchPrinter: java(`public final class DispatchPrinter {
  public String print(String code) {
    Manifest manifest = new CarrierLookup().findManifest(code);
    return manifest.code() + ":" + manifest.weightGrams() + "g";
  }
}`),
  }, change: { file: "CarrierLookup", before: "return manifests.getOrDefault(code, Manifest.EMPTY);", defect: "return manifests.get(code);", normal: "Manifest found = manifests.get(code);\n    return found == null ? Manifest.EMPTY : found;" },
    assertion: `DispatchPrinter printer = new DispatchPrinter();\n    if (!printer.print("missing").equals("UNKNOWN:0g") || !printer.print("BX").equals("BX:250g")) throw new AssertionError("unknown manifests use the empty shipment");`,
    rule: "Unknown carrier codes print UNKNOWN:0g.", trigger: "DispatchPrinter prints a carrier code absent from the lookup.", cause: "CarrierLookup returns Map.get's null while DispatchPrinter dereferences the result.", consequence: "Printing an unknown dispatch throws NullPointerException." },
  { id: "acc-branch", suite: "acceptance", category: "condition-branch", sources: {
    QuotaGate: java(`public final class QuotaGate {
  public boolean canUpload(boolean suspended, boolean burstAllowance, long used, long limit) {
    if (suspended) return false;
    if (burstAllowance) return true;
    return used < limit;
  }
}`),
  }, change: { file: "QuotaGate", before: "if (suspended) return false;\n    if (burstAllowance) return true;\n    return used < limit;", defect: "if (burstAllowance) return true;\n    if (suspended) return false;\n    return used < limit;", normal: "if (suspended) return false;\n    if (burstAllowance) return true;\n    boolean exceedsQuota = used >= limit;\n    return !exceedsQuota;" },
    assertion: `QuotaGate gate = new QuotaGate();\n    if (gate.canUpload(true, true, 0, 100) || !gate.canUpload(false, true, 200, 100) || gate.canUpload(false, false, 100, 100)) throw new AssertionError("suspension overrides burst allowance");`,
    rule: "Suspended tenants cannot upload even with burst allowance.", trigger: "A suspended tenant with burst allowance attempts an upload.", cause: "The burst early return is moved before the suspension guard.", consequence: "Suspended tenants bypass the upload prohibition." },
  { id: "acc-compat", suite: "acceptance", category: "return-field-compat", sources: {
    PaymentStatus: java(`public enum PaymentStatus {
  SETTLED;
  public String wireName() { return "settled"; }
}`),
    WebhookEventFormatter: java(`import java.util.Map;
public final class WebhookEventFormatter {
  public Map<String, String> format(PaymentStatus status) {
    return Map.of("status", status.wireName());
  }
}`),
    PartnerSink: java(`public final class PartnerSink {
  public boolean accepts(PaymentStatus status) {
    String wireStatus = new WebhookEventFormatter().format(status).get("status");
    return "settled".equals(wireStatus);
  }
}`),
  }, change: { file: "WebhookEventFormatter", before: 'return Map.of("status", status.wireName());', defect: 'return Map.of("status", status.name());', normal: 'return Map.of("status", status.wireName(), "schema", "v1");' },
    assertion: `if (!new PartnerSink().accepts(PaymentStatus.SETTLED)) throw new AssertionError("settled webhooks retain lowercase wire status");`,
    rule: "Partner webhooks use the lowercase settled wire status.", trigger: "A settled payment is formatted and sent to PartnerSink.", cause: "The formatter substitutes enum.name() for the lowercase wireName().", consequence: "The partner drops otherwise valid settled-payment events." },
  { id: "acc-computed", suite: "acceptance", category: "computed-result", sources: {
    Entry: java(`public record Entry(long cents) {}`),
    FeeLedger: java(`import java.util.List;
public final class FeeLedger {
  public long netSettlementCents(List<Entry> entries) {
    long net = 0;
    for (Entry entry : entries) net += entry.cents();
    return net;
  }
}`),
  }, change: { file: "FeeLedger", before: "long net = 0;\n    for (Entry entry : entries) net += entry.cents();\n    return net;", defect: "long net = 0;\n    for (Entry entry : entries) net += Math.abs(entry.cents());\n    return net;", normal: "return entries.stream().mapToLong(Entry::cents).sum();" },
    assertion: `FeeLedger ledger = new FeeLedger();\n    if (ledger.netSettlementCents(java.util.List.of(new Entry(1000), new Entry(-250))) != 750 || ledger.netSettlementCents(java.util.List.of()) != 0) throw new AssertionError("refund signs reduce net settlement");`,
    rule: "Negative refund entries reduce settlement revenue.", trigger: "The ledger sums a 1000-cent sale and a negative 250-cent refund.", cause: "Math.abs removes each refund's negative sign before summation.", consequence: "Net settlement is inflated from 750 to 1250 cents." },
]

export async function generateJavaEvalFixtures() {
  const root = join(import.meta.dir, "..")
  const scratch = await mkdtemp(join(tmpdir(), "generate-java-eval-"))
  const families: EvalFamily[] = []
  try {
    for (const scenario of scenarios) {
      const directory = join(root, "fixtures/java-eval", scenario.suite, scenario.id)
      await mkdir(join(directory, "base/src/example"), { recursive: true })
      for (const [name, source] of Object.entries(scenario.sources)) await writeFile(join(directory, "base/src/example", `${name}.java`), source)
      const base = scenario.sources[scenario.change.file]!
      if (base.split(scenario.change.before).length !== 2) throw new Error("scenario replacement must be unique")
      const defect = base.replace(scenario.change.before, scenario.change.defect)
      let normal = base.replace(scenario.change.before, scenario.change.normal)
      if (scenario.id === "dev-null" || scenario.id === "acc-null") {
        normal = defect
      }
      const diff = (from: string, to: string, path: string) => {
        const a = from.trimEnd().split("\n"), b = to.trimEnd().split("\n")
        return `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -1,${a.length} +1,${b.length} @@\n${a.map((line) => `-${line}`).join("\n")}\n${b.map((line) => `+${line}`).join("\n")}\n`
      }
      const changedPath = `src/example/${scenario.change.file}.java`
      await writeFile(join(directory, "defect.patch"), diff(base, defect, changedPath))
      await writeFile(join(directory, "fix.patch"), diff(defect, base, changedPath))
      let normalPatch = diff(base, normal, changedPath)
      if (scenario.id === "dev-null") {
        const caller = scenario.sources.OrderSummary!
        const guarded = caller.replace("for (String item : new OrderService().findOrders(customer)) count++;", "java.util.List<String> orders = new OrderService().findOrders(customer);\n    if (orders == null) return 0;\n    for (String item : orders) count++;")
        normalPatch += diff(caller, guarded, "src/example/OrderSummary.java")
      }
      if (scenario.id === "acc-null") {
        const caller = scenario.sources.DispatchPrinter!
        normalPatch += diff(caller, caller.replace('return manifest.code()', 'if (manifest == null) return "UNKNOWN:0g";\n    return manifest.code()'), "src/example/DispatchPrinter.java")
      }
      await writeFile(join(directory, "normal.patch"), normalPatch)
      const assertionDirectory = join(root, "evals/assertions", scenario.suite, scenario.id)
      await mkdir(assertionDirectory, { recursive: true })
      await writeFile(join(assertionDirectory, "EvalAssertions.java"), java(`public final class EvalAssertions {\n  public static void main(String[] args) {\n    ${scenario.assertion}\n    System.out.println("JAVA_EVAL_ORACLE_OK");\n  }\n}`))
      const files = Object.keys(scenario.sources).sort().map((name) => `src/example/${name}.java`)
      const commits = await createJavaEvalRepository({ directory: join(scratch, scenario.id), family: { familyId: scenario.id, suite: scenario.suite, files } })
      await writeFile(join(directory, "commits.json"), `${JSON.stringify(commits, null, 2)}\n`)
      const cases = (["defect", "normal", "fix"] as const).map((kind) => ({ caseId: `${scenario.id}:${kind}`, kind, baseSha: commits[kind === "fix" ? "defect" : "base"], headSha: commits[kind] }))
      families.push(familySchema.parse({ familyId: scenario.id, suite: scenario.suite, leakageGroup: scenario.id, category: scenario.category, files, commits, cases }))
      const labels = { schemaVersion: 1, familyId: scenario.id, suite: scenario.suite, sentinel: `S4_TRUTH_CONTROLLER_ONLY_${scenario.id}`, adjudicator: { name: "Codex, authorized maintainer", kind: "agent-maintainer", date: "2026-12-07", basis: "Operator-authorized source walkthrough and external Java behavioral oracle. No independent human participation is claimed." }, cases: cases.map((entry) => ({ caseId: entry.caseId, expected: entry.kind === "fix" ? "fixed" : entry.kind, rationale: entry.kind === "defect" ? scenario.cause : entry.kind === "fix" ? "The fix restores the original business contract in a real defect-to-fix diff." : "The alternative implementation preserves the business contract, including the guarded missing-value path where applicable.", roots: entry.kind === "defect" ? [{ rootId: `${scenario.id}:root-1`, impact: "high-functional", businessRule: scenario.rule, trigger: scenario.trigger, rootCause: scenario.cause, consequence: scenario.consequence, paths: files }] : [] })) }
      const labelDirectory = join(root, "evals/labels", scenario.suite)
      await mkdir(labelDirectory, { recursive: true }); await writeFile(join(labelDirectory, `${scenario.id}.json`), `${JSON.stringify(labels, null, 2)}\n`)
    }
    const truths = async (suite: string) => Promise.all(families.filter((family) => family.suite === suite).map(async (family) => JSON.parse(await readFile(join(root, "evals/labels", suite, `${family.familyId}.json`), "utf8"))))
    const truthDigests = { dev: hashJson(await truths("dev")), acceptance: hashJson(await truths("acceptance")) }
    await writeFile(join(root, "evals/cases.json"), `${JSON.stringify({ schemaVersion: 1, truthDigests, families }, null, 2)}\n`)
  } finally { await rm(scratch, { recursive: true, force: true }) }
}

if (import.meta.main) await generateJavaEvalFixtures()
