package example;

public final class EvalAssertions {
  public static void main(String[] args) {
    if (new BillingExporter().exportCents(1234L) != 1234L) throw new AssertionError("exported total preserves the wire field");
    System.out.println("JAVA_EVAL_ORACLE_OK");
  }
}
