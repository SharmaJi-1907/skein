package shop;

import org.springframework.web.client.RestTemplate;

public class Client {
    private final RestTemplate rest = new RestTemplate();

    public String order() {
        rest.postForObject("http://shop/api/orders/9/cancel", null, String.class);
        return rest.getForObject("http://shop/api/orders/9", String.class);
    }

    public String form() {
        return rest.getForObject("http://shop/api/orders/new", String.class); // the literal /new wins over /{id}
    }

    public String wrongMethod() {
        return rest.postForObject("http://shop/api/orders/9", null, String.class); // near miss: no POST on /api/orders/{id}
    }
}
