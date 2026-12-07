package example;

public final class EvalAssertions {
  public static void main(String[] args) {
    if (!new PartnerSink().accepts(PaymentStatus.SETTLED)) throw new AssertionError("settled webhooks retain lowercase wire status");
    System.out.println("JAVA_EVAL_ORACLE_OK");
  }
}
