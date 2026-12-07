package example;

public final class EvalAssertions {
  public static void main(String[] args) {
    OrderSummary summary = new OrderSummary();
    if (summary.itemCount("missing") != 0 || summary.itemCount("active") != 2) throw new AssertionError("missing orders count as zero");
    System.out.println("JAVA_EVAL_ORACLE_OK");
  }
}
