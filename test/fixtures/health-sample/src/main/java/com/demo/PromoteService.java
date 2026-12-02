package com.demo;

import java.util.List;
import java.util.Set;
import org.springframework.web.client.RestTemplate;

public class PromoteService {

    private static final String PAY_SECRET = "pk_live_9f8e7d6c5b4a";
    private final RestTemplate restTemplate = new RestTemplate();
    private StudentMapper studentMapper;
    private StudentRecordMapper studentRecordMapper;
    private org.springframework.data.redis.core.StringRedisTemplate redisTemplate;

    public Result promote(Long classId) {
        List<Record> records = studentRecordMapper.selectByStudent(classId);
        for (Record r : records) {
            Student s = studentMapper.selectById(r.getStudentId());
            handle(r, s);
        }
        try {
            restTemplate.getForObject("http://wk-crm:8080/crm/student", String.class);
        } catch (Exception e) {
        }
        Set<String> keys = redisTemplate.keys("student:*");
        return Result.ok(keys.size());
    }

    public Result list(Long classId) {
        return Result.ok(studentRecordMapper.selectByStudent(classId));
    }

    public Student find(Long id) {
        try {
            return studentMapper.selectById(id);
        } catch (Exception e) {
            return null;
        }
    }

    public void push(Record r) {
        try {
            restTemplate.postForObject("http://wk-crm:8080/push", r, String.class);
        } catch (Exception e) {
            log.error("push failed: " + e.toString());
            throw new RuntimeException("push failed " + e.getMessage());
        }
    }

    public void guard() {
        try {
            promote(1L);
        } catch (Throwable t) {
            log.warn("ignore");
        }
    }

    private void handle(Record r, Student s) {
        System.out.println("handle " + r.getId());
    }
}
