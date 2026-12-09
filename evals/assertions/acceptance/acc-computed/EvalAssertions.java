package example;

public final class EvalAssertions {
  public static void main(String[] args) {
    FeeLedger ledger = new FeeLedger();
    if (ledger.netSettlementCents(java.util.List.of(new Entry(1000), new Entry(-250))) != 750 || ledger.netSettlementCents(java.util.List.of()) != 0) throw new AssertionError("refund signs reduce net settlement");
    System.out.println("JAVA_EVAL_ORACLE_OK");
  }
}
