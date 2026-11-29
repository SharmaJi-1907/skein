package org.springframework.samples.demo;

import javax.persistence.EntityManager;
import javax.persistence.Query;
import org.springframework.dao.DataAccessException;
import org.springframework.samples.demo.dto.OwnerDto;

public class OwnerRepository {
    private EntityManager em;

    public Object findById(int id) throws DataAccessException {
        Query query = this.em.createQuery("SELECT owner FROM Owner owner left join fetch owner.pets WHERE owner.id =:id");
        return query.getSingleResult();
    }

    public int countVisits() {
        return (Integer) this.em.createNativeQuery("SELECT count(*) FROM visits").getSingleResult();
    }

    public OwnerDto toDto() {
        return null;
    }
}
