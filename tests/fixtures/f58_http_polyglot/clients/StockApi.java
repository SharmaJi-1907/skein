package shop;

import retrofit2.http.GET;

public interface StockApi {
    @GET("stock/{sku}")
    String level(String sku);
}
