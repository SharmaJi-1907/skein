using Microsoft.AspNetCore.Mvc;

[ApiController]
[Route("api/[controller]")]
public class CartController : ControllerBase
{
    [HttpGet("{id}")]
    public string Get(int id) { return ""; }
}
