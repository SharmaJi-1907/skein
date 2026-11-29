<?php
namespace App\Models;

class User extends Model implements \JsonSerializable
{
    use HasTimestamps;

    public function __construct(public string $name = '') {}

    protected function persist(): bool
    {
        $this->touch();
        return true;
    }

    public function jsonSerialize(): mixed
    {
        return ['name' => $this->name];
    }
}
