package example;

public final class EvalAssertions {
  public static void main(String[] args) {
    EligibilityChecker gate = new EligibilityChecker();
    if (gate.eligible(false, 20_000) || gate.eligible(true, 9_999) || !gate.eligible(true, 10_000)) throw new AssertionError("both activity and threshold are required");
    System.out.println("JAVA_EVAL_ORACLE_OK");
  }
}
