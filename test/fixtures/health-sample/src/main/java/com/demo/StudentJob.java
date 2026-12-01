package com.demo;

import java.util.List;
import com.xxl.job.core.handler.annotation.XxlJob;

public class StudentJob {

    private StudentService studentService;

    @XxlJob("syncStudentJob")
    public void sync() {
        List<Record> list = studentService.todo();
        for (Record r : list) {
            studentService.check(r);
            studentService.push(r);
            studentService.mark(r);
        }
    }
}
