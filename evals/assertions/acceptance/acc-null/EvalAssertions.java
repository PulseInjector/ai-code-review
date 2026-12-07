package example;

public final class EvalAssertions {
  public static void main(String[] args) {
    DispatchPrinter printer = new DispatchPrinter();
    if (!printer.print("missing").equals("UNKNOWN:0g") || !printer.print("BX").equals("BX:250g")) throw new AssertionError("unknown manifests use the empty shipment");
    System.out.println("JAVA_EVAL_ORACLE_OK");
  }
}
