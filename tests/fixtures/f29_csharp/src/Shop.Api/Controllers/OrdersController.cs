using Microsoft.AspNetCore.Mvc;
using Shop.Core.Services;

namespace Shop.Api.Controllers
{
    [ApiController]
    [Route("api/[controller]")]
    public class OrdersController : ControllerBase
    {
        private readonly IOrderService _service;
        private readonly System.Collections.Generic.List<int> _items = new();

        public OrdersController(IOrderService service)
        {
            _service = service;
        }

        [HttpGet("{id}")]
        public IActionResult Get(int id)
        {
            var order = _service.Find(id);
            return Ok(order);
        }

        [HttpPost]
        public void Post()
        {
            _items.ForEach(Log);
        }

        private void Log(int x) { }
    }
}
