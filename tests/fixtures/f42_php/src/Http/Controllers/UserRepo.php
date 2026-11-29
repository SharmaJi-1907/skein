<?php
namespace App\Http\Controllers;

use App\Models\User;

class UserRepo
{
    public function find(int $id): User
    {
        return new User("u$id");
    }
}
