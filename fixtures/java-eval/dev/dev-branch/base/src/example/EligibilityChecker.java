package example;

public final class EligibilityChecker {
  public boolean eligible(boolean active, int totalCents) {
    return active && totalCents >= 10_000;
  }
}
