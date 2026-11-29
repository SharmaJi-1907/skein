<?php
namespace App\Models;

trait HasTimestamps
{
    public function touch(): void
    {
        $this->updatedAt = time();
    }
}
