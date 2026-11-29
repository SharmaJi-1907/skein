<?php
namespace App\Http\Controllers;

use App\Models\User;
use App\Models\{Model as BaseModel};
use GuzzleHttp\Client;
use Illuminate\Routing\Attributes\Get;

#[Controller('/users')]
class UserController
{
    private Client $http;

    public function __construct(private UserRepo $repo)
    {
        $this->http = new Client();
    }

    #[Get('/users/{id}')]
    public function show(int $id): string
    {
        $user = $this->repo->find($id);
        $this->audit('show');
        self::log($id);
        $this->http->get('https://billing.example.com/api/invoices');
        return money(strlen($user->name));
    }

    public function store(User $user): void
    {
        $user->save();
        $fresh = User::make();
        $cb = fn(User $u) => $u->touch();
        $cb($fresh);
    }

    private function audit(string $what): void {}

    public static function log(int $id): void {}
}
