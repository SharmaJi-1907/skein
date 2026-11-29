<?php
use GuzzleHttp\Client;

function bill() {
    $client = new Client();
    $client->request('GET', 'http://app/invoices/12');
}
