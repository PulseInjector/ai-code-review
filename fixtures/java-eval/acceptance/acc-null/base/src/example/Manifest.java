package example;

public record Manifest(String code, int weightGrams) {
  public static final Manifest EMPTY = new Manifest("UNKNOWN", 0);
}
