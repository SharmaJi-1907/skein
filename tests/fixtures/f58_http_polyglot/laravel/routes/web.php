<?php
use Illuminate\Support\Facades\Route;
use App\InvoiceController;

Route::get('/invoices/{id}', [InvoiceController::class, 'show']);
