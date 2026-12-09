package example;

public final class EvalAssertions {
  public static void main(String[] args) {
    ProrationCalculator calc = new ProrationCalculator();
    if (calc.charge(3000, 10, 30) != 1000 || calc.charge(3000, 30, 30) != 3000) throw new AssertionError("partial months retain their charge");
    System.out.println("JAVA_EVAL_ORACLE_OK");
  }
}
