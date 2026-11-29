package trip

import "reflect"

type Shape interface{ Area() float64 }

type Sq struct{}

func (Sq) Area() float64 { return 1 }

type Holder struct{ cb func() }

var handlers = map[string]func(){"a": run}

var hook = func() {}

func run() {}

func getF() func() { return run }

func Dispatch(s Shape, name string, f func(), x interface{}, h *Holder) {
	s.Area()                                          // interface dispatch: at most probable
	handlers[name]()                                  // function value in a map
	f()                                               // parameter
	hook()                                            // package variable holding a function
	h.cb()                                            // closure stored in a field
	reflect.ValueOf(x).MethodByName("Area").Call(nil) // reflection
	getF()()                                          // call on a call result
	x.(Shape).Area()                                  // type assertion
	run := func() {}                                  // a local shadowing the package function
	run()
	go func() { f() }()
}

func Generic[T Shape](v T) { v.Area() } // the callee depends on the type argument
