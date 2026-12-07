package example;

import java.util.List;
public final class FeeLedger {
  public long netSettlementCents(List<Entry> entries) {
    long net = 0;
    for (Entry entry : entries) net += entry.cents();
    return net;
  }
}
