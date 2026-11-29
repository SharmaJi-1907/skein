#include <dlfcn.h>

#include <functional>
#include <memory>

struct Base {
  virtual void act() = 0;
  virtual ~Base() {}
};

Base* make();

void helper() {}
void helper(int x) {}

void target() {}

#define CALL_TWICE(f) \
  do {                \
    f();              \
    f();              \
  } while (0)

void dup();

void run_all(Base* b, std::shared_ptr<Base> sp, std::function<void()> cb, void (Base::*pm)()) {
  b->act();
  sp->act();
  auto made = make();
  made->act();
  auto fp = &target;
  fp();
  cb();
  std::invoke(pm, b);
  helper();
  helper(2);
  auto target = []() {};
  target();
  void* h = dlopen("libx.so", 0);
  auto sym = dlsym(h, "target");
  CALL_TWICE(cb);
  dup();
  undeclared_fn();
#ifdef USE_EXTRA
  ::target();
#endif
}

void shadow(std::function<void()> helper) { helper(); }
