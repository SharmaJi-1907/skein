using System.Net.Http;

public class CartClient
{
    private readonly HttpClient http = new HttpClient();

    public async void Load()
    {
        await http.GetAsync("api/cart/5");
    }
}
