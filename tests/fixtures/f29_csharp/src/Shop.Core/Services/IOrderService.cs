using Shop.Core.Models;

namespace Shop.Core.Services;

public interface IOrderService
{
    Order Find(int id);
}
