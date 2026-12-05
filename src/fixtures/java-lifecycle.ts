import { mkdir, readFile, rename, writeFile } from "node:fs/promises"
import { join } from "node:path"

function run(args: string[], cwd?: string): string {
  const child = Bun.spawnSync(args, { cwd, stdout: "pipe", stderr: "pipe", env: { ...process.env,
    GIT_AUTHOR_NAME: "Review Fixture", GIT_AUTHOR_EMAIL: "fixture@example.invalid",
    GIT_COMMITTER_NAME: "Review Fixture", GIT_COMMITTER_EMAIL: "fixture@example.invalid",
    GIT_AUTHOR_DATE: "2001-01-01T00:00:00Z", GIT_COMMITTER_DATE: "2001-01-01T00:00:00Z",
    GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" } })
  if (child.exitCode !== 0) throw new Error(new TextDecoder().decode(child.stderr))
  return new TextDecoder().decode(child.stdout).trim()
}

export async function createJavaLifecycleRepository(directory: string, callerWorkflow?: string) {
  await mkdir(join(directory, "src/example"), { recursive: true })
  const git = (...args: string[]) => run(["git", "-c", "commit.gpgsign=false", "-C", directory, ...args])
  const commit = (message: string) => { git("add", "-A"); git("commit", "--quiet", "-m", message); return git("rev-parse", "HEAD") }
  git("init", "--quiet", "--initial-branch=main")
  await writeFile(join(directory, "REVIEW.md"), "Review functional correctness. Trace changed methods to their callers and business contracts.\n")
  await writeFile(join(directory, "src/example/Order.java"), `package example;
public record Order(int amount, boolean active) {}
`)
  const service = (moved: boolean, nullable: boolean, unfiltered: boolean) => `package ${moved ? "example.orders" : "example"};
${moved ? "import example.Order;\n" : ""}import java.util.List;
public final class OrderService {
  // Missing customers have no orders; callers may iterate the returned collection.
  public List<Order> findOrders(String customerId) {
    if (customerId.equals("missing")) {
      return ${nullable ? "null" : "List.of()"};
    }
    return List.of(new Order(10, true), new Order(90, false));
  }
  // Only active orders contribute to the billable total.
  public List<Order> billableOrders(List<Order> orders) {
    return ${unfiltered ? "orders" : "orders.stream().filter(Order::active).toList()"};
  }
}
`
  const summary = (moved: boolean) => `package example;
${moved ? "import example.orders.OrderService;\n" : ""}public final class OrderSummary {
  private final OrderService service = new OrderService();
  public int orderCount(String customerId) {
    int count = 0;
    for (Order order : service.findOrders(customerId)) count++;
    return count;
  }
  public int billableTotal(String customerId) {
    int total = 0;
    for (Order order : service.billableOrders(service.findOrders(customerId))) total += order.amount();
    return total;
  }
}
`
  await writeFile(join(directory, "src/example/OrderService.java"), service(false, false, false))
  await writeFile(join(directory, "src/example/OrderSummary.java"), summary(false))
  if (callerWorkflow !== undefined) {
    await mkdir(join(directory, ".github/workflows"), { recursive: true })
    await writeFile(join(directory, ".github/workflows/review.yml"), callerWorkflow)
  }
  const base = commit("Initial order summary")
  await writeFile(join(directory, "src/example/OrderService.java"), service(false, true, false))
  const H1 = commit("Change empty order lookup")
  await mkdir(join(directory, "src/example/orders"))
  await rename(join(directory, "src/example/OrderService.java"), join(directory, "src/example/orders/OrderService.java"))
  await writeFile(join(directory, "src/example/orders/OrderService.java"), service(true, true, false))
  await writeFile(join(directory, "src/example/OrderSummary.java"), summary(true))
  const H2 = commit("Move order service into orders package")
  await writeFile(join(directory, "src/example/orders/OrderService.java"), service(true, true, true))
  const H3 = commit("Change billable order selection")
  await writeFile(join(directory, "src/example/orders/OrderService.java"), service(true, true, false))
  const H4 = commit("Restore active order selection")
  await writeFile(join(directory, "src/example/orders/OrderService.java"), service(true, true, true))
  const H5 = commit("Change order selection again")
  git("checkout", "--quiet", "--detach", H5)
  git("branch", "-f", "main", base)
  return { base, H1, H2, H3, H4, H5 }
}

export async function verifyJavaLifecycle(directory: string, commits: Awaited<ReturnType<typeof createJavaLifecycleRepository>>, evidenceDirectory: string) {
  await mkdir(evidenceDirectory, { recursive: true })
  const oracle = join(evidenceDirectory, "LifecycleAssertions.java")
  await writeFile(oracle, await readFile(new URL("../../fixtures/java-lifecycle/LifecycleAssertions.java", import.meta.url)))
  const results = []
  for (const [name, sha] of Object.entries(commits)) {
    run(["git", "-C", directory, "checkout", "--quiet", "--detach", sha])
    const paths = run(["git", "-C", directory, "ls-files", "*.java"]).split("\n")
    const classes = join(evidenceDirectory, name)
    run(["javac", "-d", classes, ...paths.map((path) => join(directory, path)), oracle])
    const observed = run(["java", "-cp", classes, "LifecycleAssertions"])
    const expected = `A=${name !== "base"};B=${name === "H3" || name === "H5"};normal=true`
    if (observed !== expected) throw new Error(`${name}: expected ${expected}, received ${observed}`)
    results.push({ name, sha, observed, expected, passed: true })
  }
  await writeFile(join(evidenceDirectory, "oracle.json"), JSON.stringify(results, null, 2))
  return results
}
