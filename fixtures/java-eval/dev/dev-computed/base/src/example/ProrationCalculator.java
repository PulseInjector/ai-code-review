package example;

public final class ProrationCalculator {
  public long charge(int monthlyCents, int usedDays, int totalDays) {
    return monthlyCents * usedDays / totalDays;
  }
}
