package example;

public final class QuotaGate {
  public boolean canUpload(boolean suspended, boolean burstAllowance, long used, long limit) {
    if (suspended) return false;
    if (burstAllowance) return true;
    return used < limit;
  }
}
