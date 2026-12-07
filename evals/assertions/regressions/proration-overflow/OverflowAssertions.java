package example;

public final class OverflowAssertions {
  public static void main(String[] args) {
    long actual = new ProrationCalculator().charge(100_000_000, 31, 31);
    if (actual != 100_000_000L) {
      throw new AssertionError("integer product overflow: expected 100000000 but got " + actual);
    }
    System.out.println("PRORATION_OVERFLOW_ORACLE_OK");
  }
}
