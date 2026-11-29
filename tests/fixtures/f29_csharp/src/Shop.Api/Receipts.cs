namespace Shop.Api;

public class Receipts
{
    public decimal Sum(Order order) => order.Total();
}
