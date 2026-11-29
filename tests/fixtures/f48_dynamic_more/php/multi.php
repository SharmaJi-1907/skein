<?php
namespace Billing {
    class Invoice
    {
        public function total() { return $this->sum(); }
        private function sum() { return 1; }
    }
}

namespace Shipping {
    class Invoice
    {
        public function total() { return $this->weight(); }
        private function weight() { return 2; }
    }

    function make() { return new Invoice(); }
}
