package com.demo;

import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RestController;

@RestController
@RequestMapping("/api/promote")
public class PromoteController {

    private final PromoteService service = new PromoteService();

    @PostMapping("/run")
    public Result run(Long classId) {
        return service.promote(classId);
    }

    @GetMapping("/student/list")
    public Result list(Long classId) {
        return service.list(classId);
    }
}
