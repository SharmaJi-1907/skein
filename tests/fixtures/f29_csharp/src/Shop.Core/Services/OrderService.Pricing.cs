using Shop.Core.Models;

namespace Shop.Core.Services;

public partial class OrderService
{
    private void Audit(Order order)
    {
        Console.WriteLine(order.Total());
    }

    public decimal Price(Order order) => order.Total();
}
