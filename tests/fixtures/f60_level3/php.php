<?php
function f($items, $limit) {
    $total = 0;
    foreach ($items as $it) {
        if ($it < 0) {
            continue;
        } elseif ($it > $limit) {
            break;
        } else {
            $total += $it;
        }
    }
    try {
        save($total);
    } catch (Exception $err) {
        log($err);
    }
    return $total;
}
