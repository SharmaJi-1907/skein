<?php
namespace Trip;

require $pluginPath;
include 'missing.php';

function helper() {}

class Base
{
    public static function create() { return new static(); }
    public function hook() {}
}

class Dyn extends Base
{
    public function run($obj, string $method, $helper)
    {
        $obj->go();
        $this->$method();
        $obj->$method();
        $f = 'helper';
        $f();
        $helper();
        call_user_func([$this, 'run']);
        call_user_func_array('Trip\helper', []);
        static::create();
        $cls = 'Trip\Base';
        $cls::create();
        new $cls();
        $this->magic();
        $x = $this->factory()->build();
        eval('helper();');
        parent::hook();
    }

    public function __call($name, $args) {}
}
