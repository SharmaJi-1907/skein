using Shop.Core.Models;
using static Shop.Core.Util.Guard;

namespace Shop.Core.Services;

public partial class OrderService : IOrderService
{
    public Order Find(int id)
    {
        NotNull(id, "id");
        var order = new Order { Id = id };
        Audit(order);
        return order;
    }
}
