package example;

public final class EvalAssertions {
  public static void main(String[] args) {
    QuotaGate gate = new QuotaGate();
    if (gate.canUpload(true, true, 0, 100) || !gate.canUpload(false, true, 200, 100) || gate.canUpload(false, false, 100, 100)) throw new AssertionError("suspension overrides burst allowance");
    System.out.println("JAVA_EVAL_ORACLE_OK");
  }
}
