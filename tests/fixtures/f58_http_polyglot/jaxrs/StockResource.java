package shop;

import jakarta.ws.rs.*;

@Path("/stock")
public class StockResource {
    @GET
    @Path("/{sku}")
    public String level(String sku) { return sku; }

    @DELETE
    public void clear() {}
}
