package shop;

import org.springframework.web.bind.annotation.*;

@RestController
@RequestMapping("/api/orders")
public class OrderController {
    @GetMapping("/{id}")
    public String get(String id) { return id; }

    @GetMapping({ "/new", "/create" })
    public String form() { return "form"; }

    @RequestMapping(value = "/{id}/cancel", method = RequestMethod.POST)
    public String cancel(String id) { return id; }
}
