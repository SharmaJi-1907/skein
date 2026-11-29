<?php
require_once __DIR__ . '/../src/Support/helpers.php';
require 'bootstrap.php';

use App\Http\Controllers\UserController;

$controller = new UserController(new App\Http\Controllers\UserRepo());
echo $controller->show(1);
echo money(100);
