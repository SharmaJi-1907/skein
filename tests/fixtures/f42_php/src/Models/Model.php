<?php
namespace App\Models;

abstract class Model
{
    public function save(): bool
    {
        return $this->persist();
    }

    abstract protected function persist(): bool;

    public static function make(): static
    {
        return new static();
    }
}
